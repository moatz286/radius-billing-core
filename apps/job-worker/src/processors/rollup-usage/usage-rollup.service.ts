import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService, runUsageRollup, type RollupReport } from '@app/database';
import pg from 'pg';
import { parseRollupConfig } from './rollup-config.js';

@Injectable()
export class UsageRollupService {
  private readonly logger = new Logger(UsageRollupService.name);

  constructor(private readonly db: DatabaseService) {}

  async run(): Promise<RollupReport> {
    const config = parseRollupConfig(process.env);
    const report = await runUsageRollup(
      {
        db: this.db,
        connect: async () => {
          const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
          await c.connect();
          return c;
        },
      },
      config,
    );
    if (report.skipped) {
      this.logger.log('Another instance is running the usage rollup; skipped.');
      return report;
    }
    this.logger.log(
      `Usage rollup: ${report.days.length} day(s) written (${report.backfilled} never rolled up before), ${report.sourceRows} session row(s).`,
    );
    if (report.remainingBackfill > 0) {
      // Not an error: retention simply waits, and the next run continues.
      this.logger.warn(`${report.remainingBackfill} older day(s) still to be rolled up; the next run continues.`);
    }
    return report;
  }
}
