import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { DatabaseModule } from '@app/database';
import { AuthController } from './auth.controller.js';
import { CredentialsService } from './credentials.service.js';
import { JwtAuth } from './jwt-auth.provider.js';
import { ImpersonationController, ImpersonationInterceptor, ImpersonationService } from './impersonation.js';
import { UsersRepository } from './users.repository.js';

@Module({
  imports: [DatabaseModule],
  controllers: [AuthController, ImpersonationController],
  providers: [UsersRepository, CredentialsService, JwtAuth, ImpersonationService, { provide: APP_INTERCEPTOR, useClass: ImpersonationInterceptor }],
  exports: [UsersRepository, CredentialsService],
})
export class AuthModule {}
