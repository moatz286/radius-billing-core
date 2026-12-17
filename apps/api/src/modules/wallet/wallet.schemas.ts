import { z } from 'zod';
import { pageSchema } from '../../common/pagination.js';
import { moneySchema, signedMoneySchema } from '../../common/money.js';

export const saleSchema = z.object({
  planId: z.uuid(),
  quantity: z.number().int().min(1).max(200),
  layout: z.enum(['A4', 'T58', 'T80']).default('T80'),
  /** The sales outlet these cards are handed to. A reseller names one of their own; an admin one of the provider's own. */
  outletId: z.uuid().optional(),
  /** Cash taken at the counter. The sale records what was handed over and the change due. */
  tender: z.object({ method: z.literal('CASH'), received: moneySchema }).optional(),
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
  /** Only the rows this user made (a sale, an adjustment, a refund). An admin may filter by any user of the tenant. */
  userId: z.uuid().optional(),
  type: z.enum(['TOPUP', 'VOUCHER_SALE', 'ONLINE_SALE', 'REFUND', 'ADJUSTMENT', 'SUBSCRIPTION']).optional(),
});
export type ListTransactions = z.infer<typeof listTransactionsSchema>;
