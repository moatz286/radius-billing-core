import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { QUEUES } from '@app/queue';
import { VoucherLifecycleProcessor } from './voucher-lifecycle.processor.js';
import { VoucherLifecycleScheduler } from './voucher-lifecycle.scheduler.js';
import { VoucherLifecycleService } from './voucher-lifecycle.service.js';

@Module({
  imports: [BullModule.registerQueue({ name: QUEUES.VOUCHER_LIFECYCLE }), DatabaseModule],
  providers: [VoucherLifecycleService, VoucherLifecycleProcessor, VoucherLifecycleScheduler],
})
export class VoucherLifecycleModule {}
