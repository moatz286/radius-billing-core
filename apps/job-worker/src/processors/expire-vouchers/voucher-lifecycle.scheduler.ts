import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { QUEUES, VOUCHER_LIFECYCLE_SCHEDULER_ID } from '@app/queue';
import type { Queue } from 'bullmq';
import { parseLifecycleConfig } from './lifecycle-config.js';

/** Every minute: a voucher should show as active, expired or depleted within a minute of it happening. */
export const VOUCHER_LIFECYCLE_CRON = '* * * * *';

@Injectable()
export class VoucherLifecycleScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(VoucherLifecycleScheduler.name);

  constructor(@InjectQueue(QUEUES.VOUCHER_LIFECYCLE) private readonly queue: Queue) {}

  async onApplicationBootstrap(): Promise<void> {
    parseLifecycleConfig(process.env); // invalid settings stop the worker at startup
    await this.queue.upsertJobScheduler(
      VOUCHER_LIFECYCLE_SCHEDULER_ID,
      { pattern: VOUCHER_LIFECYCLE_CRON, tz: 'Africa/Khartoum' },
      {
        name: 'run',
        data: {},
        // The next tick is a minute away, so one quick retry is enough.
        opts: { attempts: 2, backoff: { type: 'fixed', delay: 10_000 }, removeOnComplete: { count: 20 }, removeOnFail: { count: 100 } },
      },
    );
    this.logger.log(`Scheduled the voucher lifecycle (${VOUCHER_LIFECYCLE_CRON}).`);
  }
}
