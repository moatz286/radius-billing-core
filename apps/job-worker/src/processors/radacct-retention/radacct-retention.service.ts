import { Injectable, Logger } from '@nestjs/common';
import { GcsArchiveStore, LocalDirArchiveStore, type ArchiveStore } from '@app/archive';
import {
  DatabaseService,
  RetentionError,
  retentionAlerts,
  runRadacctRetention,
  type RetentionReport,
} from '@app/database';
import { UnrecoverableError } from 'bullmq';
import pg from 'pg';
import { parseRetentionConfig, type ArchiveTarget } from './retention-config.js';

/** Retention ran but something needs a person: not retried. */
export class RetentionAlert extends UnrecoverableError {
  constructor(
    readonly alerts: string[],
    readonly report: RetentionReport,
  ) {
    super(alerts.join(' '));
    this.name = 'RetentionAlert';
  }
}

function storeFor(target: ArchiveTarget | null): ArchiveStore | undefined {
  if (!target) return undefined;
  return target.kind === 'gcs' ? new GcsArchiveStore(target.bucket) : new LocalDirArchiveStore(target.dir);
}

@Injectable()
export class RadacctRetentionService {
  private readonly logger = new Logger(RadacctRetentionService.name);

  constructor(private readonly db: DatabaseService) {}

  async run(): Promise<RetentionReport | null> {
    const config = parseRetentionConfig(process.env);
    if (config.mode === 'off') {
      this.logger.log('radacct retention is off.');
      return null;
    }
    let report: RetentionReport;
    try {
      report = await runRadacctRetention(
        {
          db: this.db,
          store: storeFor(config.archive),
          connect: async () => {
            const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
            await c.connect();
            return c;
          },
        },
        { mode: config.mode, keepMonths: config.keepMonths, maxPerRun: config.maxPerRun, keyPrefix: config.keyPrefix },
      );
    } catch (e) {
      // A failed integrity check will not fix itself on retry; an outage might.
      if (e instanceof RetentionError) throw new UnrecoverableError(e.message);
      throw e;
    }

    if (report.skipped) {
      this.logger.log('Another instance is running radacct retention; skipped.');
      return report;
    }
    this.logger.log(
      `radacct retention (${report.mode}): ${report.candidates.length} past retention, ${report.blocked.length} blocked, ` +
        `detached ${report.detached.length}, archived ${report.archived.length}, dropped ${report.dropped.length}.`,
    );
    if (report.mode === 'dry-run') {
      for (const b of report.blocked) this.logger.warn(`[dry-run] ${b.partition} would be blocked: ${b.reasons.join(' ')}`);
    }
    const alerts = retentionAlerts(report);
    if (alerts.length > 0) {
      for (const a of alerts) this.logger.error(a);
      throw new RetentionAlert(alerts, report);
    }
    return report;
  }
}
