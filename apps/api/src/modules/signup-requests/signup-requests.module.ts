import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { PlatformTiersModule } from '../platform-tiers/platform-tiers.js';
import { TenantsModule } from '../tenants/tenants.module.js';
import { SignupRequestsController, SignupRequestsService } from './signup-requests.js';

@Module({ imports: [DatabaseModule, TenantsModule, PlatformTiersModule], controllers: [SignupRequestsController], providers: [SignupRequestsService] })
export class SignupRequestsModule {}
