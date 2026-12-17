import { Body, Controller, Delete, Get, Headers, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { AccessPolicy } from '../../common/access.policy.js';
import { requireIdempotencyKey } from '../../common/idempotency.js';
import type { AuthUser } from '../auth/auth-user.js';
import {
  bulkSchema, buyAddOnSchema, createSubscriberSchema, entrySchema, expirySchema, ledgerSchema, quotaSchema, usageSchema, listSubscribersSchema, passwordBodySchema, renewSchema, summarySubscribersSchema, trashActionSchema, trashListSchema, updateSubscriberSchema,
  type Bulk, type BuyAddOn, type CreateSubscriber, type EntryBody, type LedgerQuery, type QuotaBody, type SetExpiry, type UsageBody, type ListSubscribers, type PasswordBody, type Renew, type SummarySubscribers, type TrashAction, type TrashList, type UpdateSubscriber,
} from './subscribers.schemas.js';
import { SubscribersService } from './subscribers.service.js';
import { Staff } from '../../common/staff.decorator.js';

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

  /** One action over many subscribers (by ids, or by the list's filters). Each is its own transaction; the reply says which failed and why. */
  @Can(AccessPolicy, 'seller')
  @Post('bulk')
  bulk(@CurrentUser() user: AuthUser, @Headers('idempotency-key') key: string | undefined, @Body({ schema: bulkSchema }) body: Bulk) {
    return this.subscribers.bulk(user, body, key);
  }

  /** Deleted subscribers, restorable for 30 days. */
  @Staff('subscribers.delete')
  @Get('trash')
  trash(@CurrentUser() user: AuthUser, @Query({ schema: trashListSchema }) query: TrashList) {
    return this.subscribers.trash(user, query);
  }

  @Staff('subscribers.delete')
  @Post('trash/restore')
  restore(@CurrentUser() user: AuthUser, @Body({ schema: trashActionSchema }) body: TrashAction) {
    return this.subscribers.restore(user, body);
  }

  /** Deletes for good: the named ones, or with `all` the whole trash. */
  @Staff('subscribers.delete')
  @Post('trash/purge')
  purgeTrash(@CurrentUser() user: AuthUser, @Body({ schema: trashActionSchema }) body: TrashAction) {
    return this.subscribers.purgeTrash(user, body);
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

  /** Take back a renewal, an activation or an add-on: the money returns and what it bought is undone. Admin only; one charge, once. */
  @Staff('subscribers.refund')
  @Post(':id/charges/:transactionId/refund')
  refundCharge(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Param('transactionId', { schema: idSchema }) transactionId: string) {
    return this.subscribers.refundCharge(user, id, transactionId);
  }

  /** Buy an add-on package (extra data or time for the rest of this period). */
  @Can(AccessPolicy, 'seller')
  @Post(':id/addons')
  buyAddOn(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Headers('idempotency-key') key: string | undefined, @Body({ schema: buyAddOnSchema }) body: BuyAddOn) {
    return this.subscribers.buyAddOn(user, id, body, requireIdempotencyKey(key));
  }

  /** The customer paid in. */
  @Can(AccessPolicy, 'seller')
  @Post(':id/balance')
  addBalance(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Headers('idempotency-key') key: string | undefined, @Body({ schema: entrySchema }) body: EntryBody) {
    return this.subscribers.addBalance(user, id, body, requireIdempotencyKey(key));
  }

  @Can(AccessPolicy, 'seller')
  @Get(':id/ledger')
  ledger(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Query({ schema: ledgerSchema }) query: LedgerQuery) {
    return this.subscribers.ledger(user, id, query);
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

  /** An amount the customer owes. */
  @Staff('subscribers.adjust')
  @Post(':id/debt')
  addDebt(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Headers('idempotency-key') key: string | undefined, @Body({ schema: entrySchema }) body: EntryBody) {
    return this.subscribers.addDebt(user, id, body, requireIdempotencyKey(key));
  }

  /** Record consumption by hand (add, or set an exact figure). */
  @Staff('subscribers.adjust')
  @Post(':id/usage')
  usage(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Headers('idempotency-key') key: string | undefined, @Body({ schema: usageSchema }) body: UsageBody) {
    return this.subscribers.adjustUsage(user, id, body, requireIdempotencyKey(key));
  }

  /** Grant extra data or time for the rest of this period. */
  @Staff('subscribers.adjust')
  @Post(':id/quota')
  quota(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Headers('idempotency-key') key: string | undefined, @Body({ schema: quotaSchema }) body: QuotaBody) {
    return this.subscribers.grantQuota(user, id, body, requireIdempotencyKey(key));
  }

  @Staff('subscribers.adjust')
  @Post(':id/expiry')
  expiry(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: expirySchema }) body: SetExpiry) {
    return this.subscribers.setExpiry(user, id, body);
  }

  @Staff('subscribers.suspend')
  @Post(':id/disable')
  disable(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.subscribers.disable(user, id);
  }

  @Staff('subscribers.suspend')
  @Post(':id/enable')
  enable(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.subscribers.enable(user, id);
  }

  @Staff('subscribers.delete')
  @Delete(':id')
  remove(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.subscribers.remove(user, id);
  }
}
