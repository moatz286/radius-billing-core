import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { PartitionUpkeepJobData } from '@app/queue';
import { QUEUES } from '@app/queue';
import type { PartitionUpkeepResult } from '@app/database';
import type { Job } from 'bullmq';
import { PartitionUpkeepService } from './partition-upkeep.service.js';

@Processor(QUEUES.PARTITION_UPKEEP)
export class PartitionUpkeepProcessor extends WorkerHost {
  constructor(private readonly upkeep: PartitionUpkeepService) {
    super();
  }

  process(job: Job<PartitionUpkeepJobData>): Promise<PartitionUpkeepResult> {
    return this.upkeep.run(job.data.monthsAhead);
  }
}
