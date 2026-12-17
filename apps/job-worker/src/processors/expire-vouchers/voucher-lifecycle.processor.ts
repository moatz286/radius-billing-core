import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { LifecycleReport } from '@app/radius';
import { QUEUES } from '@app/queue';
import { VoucherLifecycleService } from './voucher-lifecycle.service.js';

@Processor(QUEUES.VOUCHER_LIFECYCLE)
export class VoucherLifecycleProcessor extends WorkerHost {
  constructor(private readonly lifecycle: VoucherLifecycleService) {
    super();
  }

  process(): Promise<LifecycleReport> {
    return this.lifecycle.run();
  }
}
