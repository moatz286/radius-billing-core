import { Module } from '@nestjs/common';
import { CryptoModule } from '@app/crypto';
import { DatabaseModule } from '@app/database';
import { NasController } from './nas.controller.js';
import { NasGroupsController, NasGroupsService } from './nas-groups.js';
import { NasMonitoringController, NasMonitoringService } from './nas-monitoring.js';
import { NasService } from './nas.service.js';

@Module({
  imports: [DatabaseModule, CryptoModule],
  controllers: [NasController, NasGroupsController, NasMonitoringController],
  providers: [NasService, NasGroupsService, NasMonitoringService],
  exports: [NasService],
})
export class NasModule {}
