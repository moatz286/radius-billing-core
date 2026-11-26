import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import {
  PARTITION_UPKEEP_SCHEDULER_ID,
  QUEUES,
  type PartitionUpkeepJobData,
} from '@app/queue';
import type { Queue } from 'bullmq';

export const DEFAULT_MONTHS_AHEAD = 3;

/** Once a day at 02:10 Khartoum time, plus once whenever a worker starts. */
export const PARTITION_UPKEEP_CRON = '10 2 * * *';

// Transient failures (database restarting) retry; alerts never do (see service).
const JOB_OPTS = {
  attempts: 3,
  backoff: { type: 'exponential' as const, delay: 60_000 },
  removeOnComplete: { count: 30 },
  removeOnFail: { count: 100 },
};

export function monthsAheadFromEnv(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_MONTHS_AHEAD;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 2 || n > 24) {
    throw new Error('PARTITION_MONTHS_AHEAD must be an integer from 2 to 24.');
  }
  return n;
}

@Injectable()
export class PartitionUpkeepScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(PartitionUpkeepScheduler.name);

  constructor(@InjectQueue(QUEUES.PARTITION_UPKEEP) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    const data: PartitionUpkeepJobData = {
      monthsAhead: monthsAheadFromEnv(process.env.PARTITION_MONTHS_AHEAD),
    };
    // Upsert: restarts and several instances all converge on one schedule.
    await this.queue.upsertJobScheduler(
      PARTITION_UPKEEP_SCHEDULER_ID,
      { pattern: PARTITION_UPKEEP_CRON, tz: 'Africa/Khartoum' },
      { name: 'run', data, opts: JOB_OPTS },
    );
    // A fresh deploy should not wait for 02:10 to get its partitions.
    await this.queue.add('startup', data, JOB_OPTS);
    this.logger.log(`Scheduled radacct partition upkeep (${PARTITION_UPKEEP_CRON} Khartoum time) and queued a startup run.`);
  }
}
