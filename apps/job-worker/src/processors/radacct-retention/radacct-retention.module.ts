import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { QUEUES } from '@app/queue';
import { RadacctRetentionProcessor } from './radacct-retention.processor.js';
import { RadacctRetentionScheduler } from './radacct-retention.scheduler.js';
import { RadacctRetentionService } from './radacct-retention.service.js';

@Module({
  imports: [BullModule.registerQueue({ name: QUEUES.RADACCT_RETENTION }), DatabaseModule],
  providers: [RadacctRetentionService, RadacctRetentionProcessor, RadacctRetentionScheduler],
})
export class RadacctRetentionModule {}
