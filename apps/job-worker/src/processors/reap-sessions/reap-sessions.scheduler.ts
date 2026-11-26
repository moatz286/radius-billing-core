import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { QUEUES, REAP_SESSIONS_SCHEDULER_ID } from '@app/queue';
import type { Queue } from 'bullmq';
import { parseReapConfig } from './reap-config.js';

/** Every 5 minutes, so a dead NAS's sessions are closed soon after the threshold passes. */
export const REAP_SESSIONS_CRON = '*/5 * * * *';

@Injectable()
export class ReapSessionsScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(ReapSessionsScheduler.name);

  constructor(@InjectQueue(QUEUES.REAP_SESSIONS) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    const config = parseReapConfig(process.env); // invalid settings stop the worker at startup
    if (config.mode === 'off') {
      await this.queue.removeJobScheduler(REAP_SESSIONS_SCHEDULER_ID);
      this.logger.log('Session reaping is off; schedule removed.');
      return;
    }
    await this.queue.upsertJobScheduler(
      REAP_SESSIONS_SCHEDULER_ID,
      { pattern: REAP_SESSIONS_CRON, tz: 'Africa/Khartoum' },
      {
        name: 'run',
        data: {},
        // The next tick is five minutes away, so retry once and move on.
        opts: { attempts: 2, backoff: { type: 'fixed', delay: 30_000 }, removeOnComplete: { count: 20 }, removeOnFail: { count: 100 } },
      },
    );
    this.logger.log(`Scheduled session reaping (${REAP_SESSIONS_CRON}, mode ${config.mode}).`);
  }
}
