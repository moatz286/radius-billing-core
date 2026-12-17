import { Module } from '@nestjs/common';
import { CryptoModule } from '@app/crypto';
import { DatabaseModule } from '@app/database';
import { CommandDeliveryService } from './processors/coa/command-delivery.service.js';
import { DeviceProbeService } from './processors/probe/device-probe.service.js';
import { NetWorkerController } from './net-worker.controller.js';

@Module({
  imports: [DatabaseModule, CryptoModule],
  controllers: [NetWorkerController],
  providers: [CommandDeliveryService, DeviceProbeService],
})
export class NetWorkerModule {}
