import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { TenantsModule } from '../tenants/tenants.module.js';
import { SignupRequestsController, SignupRequestsService } from './signup-requests.js';

@Module({ imports: [DatabaseModule, TenantsModule], controllers: [SignupRequestsController], providers: [SignupRequestsService] })
export class SignupRequestsModule {}
