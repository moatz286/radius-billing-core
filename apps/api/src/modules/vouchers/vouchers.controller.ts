import { Readable } from 'node:stream';
import { Body, Controller, Delete, Get, HttpCode, Header, Param, Post, Query, Res, StreamableFile } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { AccessPolicy } from '../../common/access.policy.js';
import type { AuthUser } from '../auth/auth-user.js';
import { khartoumToday } from '../../common/khartoum.js';
import { addCardsSchema, addDataSchema, listBatchesSchema, type AddCards, type AddData, type ListBatches, codeSchema, createBatchSchema, deleteVouchersSchema, exportVouchersSchema, importBatchSchema, listVouchersSchema, type CreateBatch, type DeleteVouchers, type ExportVouchers, type ImportBatch, type ListVouchers, type VoucherSummary, voucherSummarySchema } from './vouchers.schemas.js';
import { VouchersService } from './vouchers.service.js';
import { Staff } from '../../common/staff.decorator.js';

@Controller()
export class VouchersController {
  constructor(private readonly vouchers: VouchersService) {}

  @Staff('vouchers.manage')
  @Post('voucher-batches')
  createBatch(@CurrentUser() user: AuthUser, @Body({ schema: createBatchSchema }) body: CreateBatch) {
    return this.vouchers.createBatch(user, body);
  }

  /** The groups of cards (batches), newest first, each with how many of its cards are in which state. */
  @Can(AccessPolicy, 'seller')
  @Get('voucher-batches')
  listBatches(@CurrentUser() user: AuthUser, @Query({ schema: listBatchesSchema }) query: ListBatches) {
    return this.vouchers.listBatches(user, query);
  }

  /** More cards in the same group. */
  @Staff('vouchers.manage')
  @Post('voucher-batches/:id/cards')
  addCards(@CurrentUser() user: AuthUser, @Param('id', { schema: z.uuid() }) id: string, @Body({ schema: addCardsSchema }) body: AddCards) {
    return this.vouchers.addToBatch(user, id, body);
  }

  /** Puts the group's never-sold cards back to brand new. Sold, used and finished cards are not touched. */
  @Staff('vouchers.manage')
  @Post('voucher-batches/:id/reset')
  resetBatch(@CurrentUser() user: AuthUser, @Param('id', { schema: z.uuid() }) id: string) {
    return this.vouchers.resetBatch(user, id);
  }

  /** Deletes the group's finished and never-sold cards, and the group itself when none is left. Sold and in-use cards stay. */
  @Staff('vouchers.manage')
  @Delete('voucher-batches/:id')
  @HttpCode(200)
  deleteBatch(@CurrentUser() user: AuthUser, @Param('id', { schema: z.uuid() }) id: string) {
    return this.vouchers.deleteBatch(user, id);
  }

  /** Extra gigabytes for the group's cards that have not been used. Used cards are not touched. */
  @Staff('vouchers.manage')
  @Post('voucher-batches/:id/data')
  addData(@CurrentUser() user: AuthUser, @Param('id', { schema: z.uuid() }) id: string, @Body({ schema: addDataSchema }) body: AddData) {
    return this.vouchers.addDataToBatch(user, id, body);
  }

  /** Imports cards made in another system, keeping their codes. Codes that clash are skipped and listed with the reason. */
  @Staff('vouchers.manage')
  @Post('voucher-batches/import')
  importBatch(@CurrentUser() user: AuthUser, @Body({ schema: importBatchSchema }) body: ImportBatch) {
    return this.vouchers.importBatch(user, body);
  }

  @Can(AccessPolicy, 'seller')
  @Get('vouchers')
  list(@CurrentUser() user: AuthUser, @Query({ schema: listVouchersSchema }) query: ListVouchers) {
    return this.vouchers.list(user, query);
  }

  /** For the list's filters: how many cards, used, not used, sold and by state, and what they earned. */
  @Can(AccessPolicy, 'seller')
  @Get('vouchers/summary')
  summary(@CurrentUser() user: AuthUser, @Query({ schema: voucherSummarySchema }) query: VoucherSummary) {
    return this.vouchers.summary(user, query);
  }

  /** Every voucher matching the list's filters, as a spreadsheet-ready CSV (UTF-8 with a byte order mark, Khartoum time). */
  @Staff('vouchers.manage')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Cache-Control', 'private, no-store')
  @Get('vouchers/export')
  async export(@CurrentUser() user: AuthUser, @Query({ schema: exportVouchersSchema }) query: ExportVouchers, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Content-Disposition', `attachment; filename="vouchers-${khartoumToday()}.csv"`);
    return new StreamableFile(Readable.from(this.vouchers.exportCsv(user, query), { objectMode: false }));
  }

  /** Deletes cards by code, or every expired and used-up card (`{ "expired": true, "olderThanDays": 30 }`). Finished or never-sold cards only. */
  @Staff('vouchers.manage')
  @Post('vouchers/delete')
  remove(@CurrentUser() user: AuthUser, @Body({ schema: deleteVouchersSchema }) body: DeleteVouchers) {
    return this.vouchers.remove(user, body);
  }

  @Can(AccessPolicy, 'seller')
  @Get('vouchers/:code')
  get(@CurrentUser() user: AuthUser, @Param('code', { schema: codeSchema }) code: string) {
    return this.vouchers.get(user, code);
  }

  /** Gives a customer a new card in place of a sold one that was never used. Asking again returns the same new card. */
  @Staff('vouchers.manage')
  @Post('vouchers/:code/reissue')
  @HttpCode(200)
  reissue(@CurrentUser() user: AuthUser, @Param('code', { schema: codeSchema }) code: string) {
    return this.vouchers.reissue(user, code);
  }

  @Staff('vouchers.manage')
  @Post('vouchers/:code/disable')
  disable(@CurrentUser() user: AuthUser, @Param('code', { schema: codeSchema }) code: string) {
    return this.vouchers.disable(user, code);
  }

  @Staff('vouchers.manage')
  @Post('vouchers/:code/enable')
  enable(@CurrentUser() user: AuthUser, @Param('code', { schema: codeSchema }) code: string) {
    return this.vouchers.enable(user, code);
  }
}
