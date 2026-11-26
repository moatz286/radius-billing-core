import { z } from 'zod';
import { pageSchema } from '../../common/pagination.js';
import { signedMoneySchema } from '../../common/money.js';

export const saleSchema = z.object({
  planId: z.uuid(),
  quantity: z.number().int().min(1).max(200),
  layout: z.enum(['A4', 'T58', 'T80']).default('T80'),
});
export type Sale = z.infer<typeof saleSchema>;

export const adjustSchema = z.object({
  /** Credit positive, debit negative. */
  amount: signedMoneySchema,
  reason: z.string().trim().min(3).max(200),
});
export type Adjust = z.infer<typeof adjustSchema>;

export const listTransactionsSchema = pageSchema.extend({
  tenantId: z.uuid().optional(),
  resellerId: z.uuid().optional(),
  type: z.enum(['TOPUP', 'VOUCHER_SALE', 'ONLINE_SALE', 'REFUND', 'ADJUSTMENT']).optional(),
});
export type ListTransactions = z.infer<typeof listTransactionsSchema>;
