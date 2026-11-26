import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { QUEUES, RADACCT_RETENTION_SCHEDULER_ID } from '@app/queue';
import type { Queue } from 'bullmq';
import { parseRetentionConfig } from './retention-config.js';

/** Daily at 03:30 Khartoum time, after the 02:10 partition upkeep. Not run at startup:
 *  a deploy should never be what deletes data. */
export const RADACCT_RETENTION_CRON = '30 3 * * *';

@Injectable()
export class RadacctRetentionScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(RadacctRetentionScheduler.name);

  constructor(@InjectQueue(QUEUES.RADACCT_RETENTION) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    // Invalid settings stop the worker at startup instead of failing at 03:30.
    const config = parseRetentionConfig(process.env);
    if (config.mode === 'off') {
      await this.queue.removeJobScheduler(RADACCT_RETENTION_SCHEDULER_ID);
      this.logger.log('radacct retention is off; schedule removed.');
      return;
    }
    await this.queue.upsertJobScheduler(
      RADACCT_RETENTION_SCHEDULER_ID,
      { pattern: RADACCT_RETENTION_CRON, tz: 'Africa/Khartoum' },
      {
        name: 'run',
        data: {},
        // A retry resumes from the ledger, so a few attempts are safe.
        opts: { attempts: 3, backoff: { type: 'exponential', delay: 300_000 }, removeOnComplete: { count: 30 }, removeOnFail: { count: 100 } },
      },
    );
    this.logger.log(`Scheduled radacct retention (${RADACCT_RETENTION_CRON} Khartoum time, mode ${config.mode}).`);
  }
}
