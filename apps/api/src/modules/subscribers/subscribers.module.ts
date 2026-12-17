import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { AddOnsController, AddOnsService } from '../addons/addons.js';
import { PlansModule } from '../plans/plans.module.js';
import { SubscriberExtensionsController, SubscriberExtensionsService } from './subscriber-extensions.js';
import { SubscriberGroupsController, SubscriberGroupsService } from './subscriber-groups.js';
import { SubscriberImportController, SubscriberImportService } from './subscriber-import.js';
import { SubscriberUsageController, SubscriberUsageReportController, SubscriberUsageService } from './subscriber-usage.js';
import { SubscriberSettingsController, SubscriberSettingsService } from './subscriber-settings.js';
import { SubscribersController } from './subscribers.controller.js';
import { SubscribersService } from './subscribers.service.js';

@Module({ imports: [DatabaseModule, PlansModule], controllers: [SubscribersController, SubscriberSettingsController, AddOnsController, SubscriberGroupsController, SubscriberImportController, SubscriberUsageController, SubscriberUsageReportController, SubscriberExtensionsController], providers: [SubscribersService, SubscriberImportService, SubscriberUsageService, SubscriberSettingsService, AddOnsService, SubscriberGroupsService, SubscriberExtensionsService], exports: [SubscribersService] })
export class SubscribersModule {}
