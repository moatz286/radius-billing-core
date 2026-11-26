import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { AccessPolicy } from '../../common/access.policy.js';
import type { AuthUser } from '../auth/auth-user.js';
import { codeSchema, createBatchSchema, listVouchersSchema, type CreateBatch, type ListVouchers } from './vouchers.schemas.js';
import { VouchersService } from './vouchers.service.js';

@Controller()
export class VouchersController {
  constructor(private readonly vouchers: VouchersService) {}

  @Can(AccessPolicy, 'tenantAdmin')
  @Post('voucher-batches')
  createBatch(@CurrentUser() user: AuthUser, @Body({ schema: createBatchSchema }) body: CreateBatch) {
    return this.vouchers.createBatch(user, body);
  }

  @Can(AccessPolicy, 'seller')
  @Get('vouchers')
  list(@CurrentUser() user: AuthUser, @Query({ schema: listVouchersSchema }) query: ListVouchers) {
    return this.vouchers.list(user, query);
  }

  @Can(AccessPolicy, 'seller')
  @Get('vouchers/:code')
  get(@CurrentUser() user: AuthUser, @Param('code', { schema: codeSchema }) code: string) {
    return this.vouchers.get(user, code);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Post('vouchers/:code/disable')
  disable(@CurrentUser() user: AuthUser, @Param('code', { schema: codeSchema }) code: string) {
    return this.vouchers.disable(user, code);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Post('vouchers/:code/enable')
  enable(@CurrentUser() user: AuthUser, @Param('code', { schema: codeSchema }) code: string) {
    return this.vouchers.enable(user, code);
  }
}
