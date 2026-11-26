import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { RetentionReport } from '@app/database';
import { QUEUES } from '@app/queue';
import { RadacctRetentionService } from './radacct-retention.service.js';

@Processor(QUEUES.RADACCT_RETENTION)
export class RadacctRetentionProcessor extends WorkerHost {
  constructor(private readonly retention: RadacctRetentionService) {
    super();
  }

  process(): Promise<RetentionReport | null> {
    return this.retention.run();
  }
}
