import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { PlansModule } from '../plans/plans.module.js';
import { VouchersController } from './vouchers.controller.js';
import { VouchersService } from './vouchers.service.js';

@Module({
  imports: [DatabaseModule, PlansModule],
  controllers: [VouchersController],
  providers: [VouchersService],
  exports: [VouchersService],
})
export class VouchersModule {}
