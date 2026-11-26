import { Module } from '@nestjs/common';
import { CryptoModule } from '@app/crypto';
import { DatabaseModule } from '@app/database';
import { NasController } from './nas.controller.js';
import { NasService } from './nas.service.js';

@Module({
  imports: [DatabaseModule, CryptoModule],
  controllers: [NasController],
  providers: [NasService],
  exports: [NasService],
})
export class NasModule {}
