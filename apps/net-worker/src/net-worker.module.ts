import { Module } from '@nestjs/common';
import { NetWorkerController } from './net-worker.controller.js';
import { NetWorkerService } from './net-worker.service.js';

@Module({
  imports: [],
  controllers: [NetWorkerController],
  providers: [NetWorkerService],
})
export class NetWorkerModule {}
