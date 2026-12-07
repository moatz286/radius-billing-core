import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { AddOnsController, AddOnsService } from '../addons/addons.js';
import { PlansModule } from '../plans/plans.module.js';
import { SubscriberSettingsController, SubscriberSettingsService } from './subscriber-settings.js';
import { SubscribersController } from './subscribers.controller.js';
import { SubscribersService } from './subscribers.service.js';

@Module({ imports: [DatabaseModule, PlansModule], controllers: [SubscribersController, SubscriberSettingsController, AddOnsController], providers: [SubscribersService, SubscriberSettingsService, AddOnsService], exports: [SubscribersService] })
export class SubscribersModule {}
