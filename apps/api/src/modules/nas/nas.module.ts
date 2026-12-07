import { Module } from '@nestjs/common';
import { CryptoModule } from '@app/crypto';
import { DatabaseModule } from '@app/database';
import { NasController } from './nas.controller.js';
import { NasGroupsController, NasGroupsService } from './nas-groups.js';
import { NasService } from './nas.service.js';

@Module({
  imports: [DatabaseModule, CryptoModule],
  controllers: [NasController, NasGroupsController],
  providers: [NasService, NasGroupsService],
  exports: [NasService],
})
export class NasModule {}
