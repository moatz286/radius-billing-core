import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { SubscribersModule } from '../subscribers/subscribers.module.js';
import { CustomerAppController, CustomerAppService } from './customer-app.js';
import { CustomerAppSettingsController, CustomerAppSettingsService } from './customer-app.settings.js';

@Module({ imports: [DatabaseModule, SubscribersModule], controllers: [CustomerAppController, CustomerAppSettingsController], providers: [CustomerAppService, CustomerAppSettingsService], exports: [CustomerAppService] })
export class CustomerAppModule {}
