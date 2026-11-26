import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { QUEUES } from '@app/queue';
import { ReapSessionsProcessor } from './reap-sessions.processor.js';
import { ReapSessionsScheduler } from './reap-sessions.scheduler.js';
import { ReapSessionsService } from './reap-sessions.service.js';

@Module({
  imports: [BullModule.registerQueue({ name: QUEUES.REAP_SESSIONS }), DatabaseModule],
  providers: [ReapSessionsService, ReapSessionsProcessor, ReapSessionsScheduler],
})
export class ReapSessionsModule {}
