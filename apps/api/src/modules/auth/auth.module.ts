import { Module } from '@nestjs/common';
import { DatabaseModule } from '@app/database';
import { AuthController } from './auth.controller.js';
import { CredentialsService } from './credentials.service.js';
import { JwtAuth } from './jwt-auth.provider.js';
import { UsersRepository } from './users.repository.js';

@Module({
  imports: [DatabaseModule],
  controllers: [AuthController],
  providers: [UsersRepository, CredentialsService, JwtAuth],
  exports: [UsersRepository, CredentialsService],
})
export class AuthModule {}
