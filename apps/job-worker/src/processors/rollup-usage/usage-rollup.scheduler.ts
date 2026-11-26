import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { QUEUES, ROLLUP_USAGE_SCHEDULER_ID } from '@app/queue';
import type { Queue } from 'bullmq';
import { parseRollupConfig } from './rollup-config.js';

/** 00:20 Khartoum time: yesterday (Khartoum) is complete, and this runs before partition upkeep
 *  (02:10) and radacct retention (03:30), which depend on it. */
export const USAGE_ROLLUP_CRON = '20 0 * * *';

const JOB_OPTS = {
  attempts: 3,
  backoff: { type: 'exponential' as const, delay: 60_000 },
  removeOnComplete: { count: 30 },
  removeOnFail: { count: 100 },
};

@Injectable()
export class UsageRollupScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(UsageRollupScheduler.name);

  constructor(@InjectQueue(QUEUES.ROLLUP_USAGE) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    parseRollupConfig(process.env); // invalid settings stop the worker at startup
    await this.queue.upsertJobScheduler(
      ROLLUP_USAGE_SCHEDULER_ID,
      { pattern: USAGE_ROLLUP_CRON, tz: 'Africa/Khartoum' },
      { name: 'run', data: {}, opts: JOB_OPTS },
    );
    // Rolling up is repeatable, so a start-up run is safe and fills any backlog.
    await this.queue.add('startup', {}, JOB_OPTS);
    this.logger.log(`Scheduled the usage rollup (${USAGE_ROLLUP_CRON} Khartoum time) and queued a startup run.`);
  }
}
