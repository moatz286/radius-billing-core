import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { ReapReport } from '@app/database';
import { QUEUES } from '@app/queue';
import { ReapSessionsService } from './reap-sessions.service.js';

@Processor(QUEUES.REAP_SESSIONS)
export class ReapSessionsProcessor extends WorkerHost {
  constructor(private readonly reaper: ReapSessionsService) {
    super();
  }

  process(): Promise<ReapReport | null> {
    return this.reaper.run();
  }
}
