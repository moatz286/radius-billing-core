import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { PlansModule } from '../plans/plans.module.js';
import { ResellersModule } from '../resellers/resellers.module.js';
import { WalletController } from './wallet.controller.js';
import { WalletService } from './wallet.service.js';

@Module({
  imports: [DatabaseModule, PlansModule, ResellersModule],
  controllers: [WalletController],
  providers: [WalletService],
  exports: [WalletService],
})
export class WalletModule {}
