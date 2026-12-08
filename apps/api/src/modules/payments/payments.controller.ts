import { Body, Controller, Get, Header, Param, Post, Put, Query, Req, StreamableFile } from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { z } from 'zod';
import { AccessPolicy } from '../../common/access.policy.js';
import type { AuthUser } from '../auth/auth-user.js';
import {
  listReceiptsSchema,
  paymentSettingsSchema,
  portalPurchaseSchema,
  receiptQuerySchema,
  rejectSchema,
  statementLinesSchema,
  topupSchema,
  type ListReceipts,
  type PaymentSettings,
  type PortalPurchase,
  type Reject,
  type StatementLines,
  type Topup,
} from './payments.schemas.js';
import { PaymentsApiService } from './payments.service.js';
import { Staff } from '../../common/staff.decorator.js';
import { Owner } from '../../common/owner.decorator.js';

const idSchema = z.uuid();
const slugSchema = z.string().trim().min(1).max(60).toLowerCase();

@Controller()
export class PaymentsController {
  constructor(private readonly payments: PaymentsApiService) {}

  // ---- Public: the customer's side. The reference id is the secret.

  @Public()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('portal/:slug')
  portal(@Param('slug', { schema: slugSchema }) slug: string) {
    return this.payments.portalInfo(slug);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('portal/:slug/purchases')
  startPurchase(@Param('slug', { schema: slugSchema }) slug: string, @Body({ schema: portalPurchaseSchema }) body: PortalPurchase) {
    return this.payments.startPortalPurchase(slug, body);
  }

  /** The body is the image itself (Content-Type image/jpeg, image/png or image/webp). */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('payments/:id/receipt')
  uploadReceipt(
    @Param('id', { schema: idSchema }) id: string,
    @Query({ schema: receiptQuerySchema }) query: { trxId: string },
    @Req() req: Request,
  ) {
    return this.payments.uploadReceipt(id, query.trxId, req.body);
  }

  @Public()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('payments/:id/status')
  status(@Param('id', { schema: idSchema }) id: string) {
    return this.payments.status(id);
  }

  // ---- A reseller adds money to their wallet.

  @Can(AccessPolicy, 'seller')
  @Post('wallet/topups')
  topup(@CurrentUser() user: AuthUser, @Body({ schema: topupSchema }) body: Topup) {
    return this.payments.startTopup(user, body.amount);
  }

  // ---- Admin: the review queue.

  @Staff('payments.review')
  @Get('payments/receipts')
  list(@CurrentUser() user: AuthUser, @Query({ schema: listReceiptsSchema }) query: ListReceipts) {
    return this.payments.listReceipts(user, query);
  }

  @Staff('payments.review')
  @Header('Cache-Control', 'private, no-store')
  @Get('payments/receipts/:id/image')
  async image(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    const blob = await this.payments.receiptImage(user, id);
    return new StreamableFile(blob.data, { type: blob.contentType });
  }

  @Staff('payments.review')
  @Post('payments/receipts/:id/approve')
  approve(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.payments.approve(user, id);
  }

  @Staff('payments.review')
  @Post('payments/receipts/:id/reject')
  reject(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: rejectSchema }) body: Reject) {
    return this.payments.reject(user, id, body.reason);
  }

  /** The body is a screenshot of the bank statement (image/jpeg, image/png or image/webp). */
  @Staff('payments.review')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('payments/statements/preview')
  previewStatement(@Req() req: Request) {
    return this.payments.previewStatement(req.body);
  }

  @Staff('payments.review')
  @Post('payments/statement-lines')
  addStatementLines(@CurrentUser() user: AuthUser, @Body({ schema: statementLinesSchema }) body: StatementLines) {
    return this.payments.addStatementLines(user, body);
  }

  @Staff('payments.settings')
  @Get('payments/settings')
  getSettings(@CurrentUser() user: AuthUser, @Query('tenantId') tenantId?: string) {
    return this.payments.getSettings(user, tenantId);
  }

  @Owner()
  @Put('payments/settings')
  updateSettings(@CurrentUser() user: AuthUser, @Body({ schema: paymentSettingsSchema }) body: PaymentSettings) {
    return this.payments.updateSettings(user, body);
  }
}
