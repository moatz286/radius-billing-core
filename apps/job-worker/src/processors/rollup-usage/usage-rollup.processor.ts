import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { RollupReport } from '@app/database';
import { QUEUES } from '@app/queue';
import { UsageRollupService } from './usage-rollup.service.js';

@Processor(QUEUES.ROLLUP_USAGE)
export class UsageRollupProcessor extends WorkerHost {
  constructor(private readonly rollup: UsageRollupService) {
    super();
  }

  process(): Promise<RollupReport> {
    return this.rollup.run();
  }
}
