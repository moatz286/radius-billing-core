import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { AuthModule } from '../auth/auth.module.js';
import { ResellersController } from './resellers.controller.js';
import { ResellersService } from './resellers.service.js';

@Module({
  imports: [DatabaseModule, AuthModule],
  controllers: [ResellersController],
  providers: [ResellersService],
  exports: [ResellersService],
})
export class ResellersModule {}
