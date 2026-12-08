import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { SignupRequestsController, SignupRequestsService } from './signup-requests.js';

@Module({ imports: [DatabaseModule], controllers: [SignupRequestsController], providers: [SignupRequestsService] })
export class SignupRequestsModule {}
