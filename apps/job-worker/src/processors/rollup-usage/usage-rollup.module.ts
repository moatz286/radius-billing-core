import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { QUEUES } from '@app/queue';
import { UsageRollupProcessor } from './usage-rollup.processor.js';
import { UsageRollupScheduler } from './usage-rollup.scheduler.js';
import { UsageRollupService } from './usage-rollup.service.js';

@Module({
  imports: [BullModule.registerQueue({ name: QUEUES.ROLLUP_USAGE }), DatabaseModule],
  providers: [UsageRollupService, UsageRollupProcessor, UsageRollupScheduler],
})
export class UsageRollupModule {}
