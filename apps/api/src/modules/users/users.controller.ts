import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { AccessPolicy } from '../../common/access.policy.js';
import type { AuthUser } from '../auth/auth-user.js';
import {
  changePasswordSchema,
  createUserSchema,
  listUsersSchema,
  resetPasswordSchema,
  updateUserSchema,
  type ChangePassword,
  type CreateUser,
  type ListUsers,
  type ResetPassword,
  type UpdateUser,
} from './users.schemas.js';
import { UsersService } from './users.service.js';

const idSchema = z.uuid();

@Controller()
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Can(AccessPolicy, 'tenantAdmin')
  @Post('users')
  create(@CurrentUser() user: AuthUser, @Body({ schema: createUserSchema }) body: CreateUser) {
    return this.users.create(user, body);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Get('users')
  list(@CurrentUser() user: AuthUser, @Query({ schema: listUsersSchema }) query: ListUsers) {
    return this.users.list(user, query);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Patch('users/:id')
  update(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: updateUserSchema }) body: UpdateUser) {
    return this.users.update(user, id, body);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Post('users/:id/password')
  @HttpCode(204)
  async resetPassword(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: resetPasswordSchema }) body: ResetPassword) {
    await this.users.resetPassword(user, id, body.password);
  }

  /** Any signed-in user, for their own account. */
  @Can.Anyone()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('auth/change-password')
  @HttpCode(204)
  async changeOwnPassword(@CurrentUser() user: AuthUser, @Body({ schema: changePasswordSchema }) body: ChangePassword) {
    await this.users.changeOwnPassword(user, body);
  }
}
