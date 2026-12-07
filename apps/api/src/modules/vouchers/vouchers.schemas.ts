import { z } from 'zod';
import { pageSchema } from '../../common/pagination.js';

export const createBatchSchema = z.object({
  tenantId: z.uuid().optional(),
  planId: z.uuid(),
  quantity: z.number().int().min(1).max(2000),
  /** Admin only: stock assigned to a reseller. */
  resellerId: z.uuid().optional(),
  /** The sales outlet the cards are handed to; it belongs to the same reseller as the batch, or to the provider when there is none. */
  outletId: z.uuid().optional(),
  layout: z.enum(['A4', 'T58', 'T80']).default('A4'),
  length: z.number().int().min(6).max(20).default(8),
  prefix: z.string().regex(/^[A-Z0-9]{0,6}$/, 'Up to 6 capital letters or digits').default(''),
});
export type CreateBatch = z.infer<typeof createBatchSchema>;

export const listVouchersSchema = pageSchema.extend({
  tenantId: z.uuid().optional(),
  status: z.enum(['UNUSED', 'ACTIVE', 'EXPIRED', 'DEPLETED', 'DISABLED', 'REFUNDED']).optional(),
  batchId: z.uuid().optional(),
  planId: z.uuid().optional(),
  resellerId: z.uuid().optional(),
  /** Matches the start of the code. */
  q: z.string().trim().min(1).max(20).toUpperCase().optional(),
});
export type ListVouchers = z.infer<typeof listVouchersSchema>;

export const codeSchema = z.string().trim().min(4).max(40).toUpperCase();

/** The export takes the list's filters, but no paging: it sends every match. */
export const exportVouchersSchema = listVouchersSchema.omit({ limit: true, cursor: true });
export type ExportVouchers = z.infer<typeof exportVouchersSchema>;
