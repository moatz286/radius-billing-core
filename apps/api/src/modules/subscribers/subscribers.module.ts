import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { PlansModule } from '../plans/plans.module.js';
import { SubscribersController } from './subscribers.controller.js';
import { SubscribersService } from './subscribers.service.js';

@Module({ imports: [DatabaseModule, PlansModule], controllers: [SubscribersController], providers: [SubscribersService], exports: [SubscribersService] })
export class SubscribersModule {}
