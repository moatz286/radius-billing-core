import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { QUEUES } from '@app/queue';
import { PartitionUpkeepProcessor } from './partition-upkeep.processor.js';
import { PartitionUpkeepScheduler } from './partition-upkeep.scheduler.js';
import { PartitionUpkeepService } from './partition-upkeep.service.js';

@Module({
  imports: [BullModule.registerQueue({ name: QUEUES.PARTITION_UPKEEP }), DatabaseModule],
  providers: [PartitionUpkeepService, PartitionUpkeepProcessor, PartitionUpkeepScheduler],
})
export class PartitionUpkeepModule {}
