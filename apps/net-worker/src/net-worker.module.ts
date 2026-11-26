import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { CommandDeliveryService } from './processors/coa/command-delivery.service.js';
import { NetWorkerController } from './net-worker.controller.js';

@Module({
  imports: [DatabaseModule],
  controllers: [NetWorkerController],
  providers: [CommandDeliveryService],
})
export class NetWorkerModule {}
