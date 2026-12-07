import { Body, Controller, Delete, Get, Headers, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { AccessPolicy } from '../../common/access.policy.js';
import { requireIdempotencyKey } from '../../common/idempotency.js';
import type { AuthUser } from '../auth/auth-user.js';
import {
  createSubscriberSchema, listSubscribersSchema, passwordBodySchema, renewSchema, summarySubscribersSchema, updateSubscriberSchema,
  type CreateSubscriber, type ListSubscribers, type PasswordBody, type Renew, type SummarySubscribers, type UpdateSubscriber,
} from './subscribers.schemas.js';
import { SubscribersService } from './subscribers.service.js';

const idSchema = z.uuid();

/** Sellers (a reseller for their own customers, an admin for all) add, renew and look after subscribers; locking and removing are the admin's. */
@Controller('subscribers')
export class SubscribersController {
  constructor(private readonly subscribers: SubscribersService) {}

  @Can(AccessPolicy, 'seller')
  @Post()
  create(@CurrentUser() user: AuthUser, @Headers('idempotency-key') key: string | undefined, @Body({ schema: createSubscriberSchema }) body: CreateSubscriber) {
    return this.subscribers.create(user, body, key);
  }

  @Can(AccessPolicy, 'seller')
  @Get()
  list(@CurrentUser() user: AuthUser, @Query({ schema: listSubscribersSchema }) query: ListSubscribers) {
    return this.subscribers.list(user, query);
  }

  @Can(AccessPolicy, 'seller')
  @Get('summary')
  summary(@CurrentUser() user: AuthUser, @Query({ schema: summarySubscribersSchema }) query: SummarySubscribers) {
    return this.subscribers.summary(user, query);
  }

  @Can(AccessPolicy, 'seller')
  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.subscribers.get(user, id);
  }

  @Can(AccessPolicy, 'seller')
  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: updateSubscriberSchema }) body: UpdateSubscriber) {
    return this.subscribers.update(user, id, body);
  }

  @Can(AccessPolicy, 'seller')
  @Post(':id/renew')
  renew(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Headers('idempotency-key') key: string | undefined, @Body({ schema: renewSchema }) body: Renew) {
    return this.subscribers.renew(user, id, body, requireIdempotencyKey(key));
  }

  @Can(AccessPolicy, 'seller')
  @Post(':id/password')
  password(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: passwordBodySchema }) body: PasswordBody) {
    return this.subscribers.resetPassword(user, id, body);
  }

  @Can(AccessPolicy, 'seller')
  @Post(':id/disconnect')
  disconnect(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.subscribers.disconnect(user, id);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Post(':id/disable')
  disable(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.subscribers.disable(user, id);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Post(':id/enable')
  enable(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.subscribers.enable(user, id);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Delete(':id')
  remove(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.subscribers.remove(user, id);
  }
}
