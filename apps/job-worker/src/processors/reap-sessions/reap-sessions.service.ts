import { Injectable, Logger } from '@nestjs/common';
import {
  DatabaseService,
  reapAlerts,
  reapStaleSessions,
  staleThresholdSeconds,
  type ReapReport,
} from '@app/database';
import { UnrecoverableError } from 'bullmq';
import pg from 'pg';
import { parseReapConfig } from './reap-config.js';

/** Many sessions were lost at once: the work is done, a person should look. Not retried. */
export class ReapAlert extends UnrecoverableError {
  constructor(
    readonly alerts: string[],
    readonly report: ReapReport,
  ) {
    super(alerts.join(' '));
    this.name = 'ReapAlert';
  }
}

@Injectable()
export class ReapSessionsService {
  private readonly logger = new Logger(ReapSessionsService.name);

  constructor(private readonly db: DatabaseService) {}

  async run(): Promise<ReapReport | null> {
    const config = parseReapConfig(process.env);
    if (config.mode === 'off') return null;

    const staleAfterSeconds = await staleThresholdSeconds(this.db, config.staleAfterMinutes * 60);
    const report = await reapStaleSessions(
      {
        db: this.db,
        connect: async () => {
          const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
          await c.connect();
          return c;
        },
      },
      { staleAfterSeconds, batchSize: config.batchSize, maxPerRun: config.maxPerRun, dryRun: config.mode === 'dry-run' },
    );

    if (report.skipped) {
      this.logger.log('Another instance is reaping sessions; skipped.');
      return report;
    }
    if (report.reaped > 0 || report.dryRun) {
      this.logger.log(
        `${report.dryRun ? '[dry-run] Would close' : 'Closed'} ${report.reaped} stale session(s) (silent for ${Math.round(staleAfterSeconds / 60)} min or more)` +
          (report.byNas.length ? `; top NAS: ${report.byNas.slice(0, 3).map((n) => `${n.nas} (${n.count})`).join(', ')}` : '') +
          '.',
      );
    }
    if (report.moreRemaining) this.logger.warn('More stale sessions remain; the next run continues.');

    const alerts = reapAlerts(report, config.alertThreshold);
    if (alerts.length > 0) {
      for (const a of alerts) this.logger.error(a);
      throw new ReapAlert(alerts, report);
    }
    return report;
  }
}
