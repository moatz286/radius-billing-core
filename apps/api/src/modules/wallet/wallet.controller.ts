import { Body, Controller, Get, Headers, Param, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { AccessPolicy } from '../../common/access.policy.js';
import { requireIdempotencyKey } from '../../common/idempotency.js';
import type { AuthUser } from '../auth/auth-user.js';
import {
  adjustSchema,
  listTransactionsSchema,
  saleSchema,
  type Adjust,
  type ListTransactions,
  type Sale,
} from './wallet.schemas.js';
import { WalletService } from './wallet.service.js';
import { Staff } from '../../common/staff.decorator.js';

const idSchema = z.uuid();
const keyHeader = (name = 'idempotency-key') => Headers(name);

@Controller()
export class WalletController {
  constructor(private readonly wallet: WalletService) {}

  @Can(AccessPolicy, 'seller')
  @Get('wallet')
  myWallet(@CurrentUser() user: AuthUser) {
    return this.wallet.myWallet(user);
  }

  /** The point of sale: debit the wallet and hand back the codes to print. */
  @Can(AccessPolicy, 'seller')
  @Post('pos/sales')
  sell(
    @CurrentUser() user: AuthUser,
    @keyHeader() key: string | undefined,
    @Body({ schema: saleSchema }) body: Sale,
  ) {
    return this.wallet.sell(user, body, requireIdempotencyKey(key));
  }

  @Staff('wallet.adjust')
  @Post('resellers/:id/adjustments')
  adjust(
    @CurrentUser() user: AuthUser,
    @Param('id', { schema: idSchema }) id: string,
    @keyHeader() key: string | undefined,
    @Body({ schema: adjustSchema }) body: Adjust,
  ) {
    return this.wallet.adjust(user, id, body, requireIdempotencyKey(key));
  }

  @Staff('sales.refund')
  @Post('sales/:id/refund')
  refund(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.wallet.refundSale(user, id);
  }

  @Can(AccessPolicy, 'seller')
  @Get('transactions')
  list(@CurrentUser() user: AuthUser, @Query({ schema: listTransactionsSchema }) query: ListTransactions) {
    return this.wallet.listTransactions(user, query);
  }
}
