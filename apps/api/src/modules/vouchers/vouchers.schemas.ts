import { z } from 'zod';
import { dayParam } from '../../common/khartoum.js';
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
  /** Cards are numbers only: they are typed on a phone keypad. */
  length: z.number().int().min(6).max(20).default(10),
  prefix: z.string().regex(/^\d{0,6}$/, 'Up to 6 digits: cards are numbers only').default(''),
});
export type CreateBatch = z.infer<typeof createBatchSchema>;

/** Cards that already exist somewhere else (another billing system): their codes are kept, so printed cards keep working. */
export const importBatchSchema = z.object({
  tenantId: z.uuid().optional(),
  planId: z.uuid(),
  codes: z.array(z.string().trim().max(64)).min(1).max(2000),
  resellerId: z.uuid().optional(),
  outletId: z.uuid().optional(),
  layout: z.enum(['A4', 'T58', 'T80']).default('A4'),
});
export type ImportBatch = z.infer<typeof importBatchSchema>;

/** Which day of a card `from` and `to` are about: when it was made, handed out, or first used. */
export const VOUCHER_DATES = ['created', 'sold', 'used'] as const;

const voucherFilters = z.object({
  tenantId: z.uuid().optional(),
  status: z.enum(['UNUSED', 'ACTIVE', 'EXPIRED', 'DEPLETED', 'DISABLED', 'REFUNDED']).optional(),
  batchId: z.uuid().optional(),
  planId: z.uuid().optional(),
  resellerId: z.uuid().optional(),
  /** A ready-made view: `used` (a customer has logged in with it, whatever its state now), `sold` (handed out), `expired` (expired or used up) or `deleted` (removed by an administrator). Without one, deleted cards are left out. */
  view: z.enum(['used', 'sold', 'expired', 'deleted']).optional(),
  /** Matches the start of the code. */
  q: z.string().trim().min(1).max(20).toUpperCase().optional(),
  dateBy: z.enum(VOUCHER_DATES).default('created'),
  /** Khartoum calendar days, both included. Either may be left out. */
  from: dayParam.optional(),
  to: dayParam.optional(),
});
const daysInOrder = (v: { from?: string; to?: string }) => !v.from || !v.to || v.from <= v.to;
const DAYS_IN_ORDER = { path: ['from'], message: 'from must not be after to' };

export const listVouchersSchema = pageSchema.extend(voucherFilters.shape).refine(daysInOrder, DAYS_IN_ORDER);
export type ListVouchers = z.infer<typeof listVouchersSchema>;

export const codeSchema = z.string().trim().min(4).max(40).toUpperCase();

/** The export takes the list's filters, but no paging: it sends every match. */
export const exportVouchersSchema = voucherFilters.refine(daysInOrder, DAYS_IN_ORDER);
export type ExportVouchers = z.infer<typeof exportVouchersSchema>;

/** The counts take the list's filters except the state and the view, which are what they count. */
export const voucherSummarySchema = voucherFilters.omit({ status: true, view: true }).refine(daysInOrder, DAYS_IN_ORDER);
export type VoucherSummary = z.infer<typeof voucherSummarySchema>;

/** Delete named cards, or every expired or used-up one (optionally only those that ended more than `olderThanDays` days ago). */
export const deleteVouchersSchema = z
  .object({
    tenantId: z.uuid().optional(),
    codes: z.array(codeSchema).min(1).max(500).optional(),
    expired: z.literal(true).optional(),
    /** Every card whose code has a letter in it (made before cards were numbers only). Sold and in-use cards are skipped. */
    lettered: z.literal(true).optional(),
    olderThanDays: z.number().int().min(0).max(3650).optional(),
  })
  .refine((v) => [v.codes, v.expired, v.lettered].filter((x) => x !== undefined).length === 1, { path: ['codes'], message: 'Give one of codes, expired or lettered' })
  .refine((v) => v.olderThanDays === undefined || v.expired, { path: ['olderThanDays'], message: 'olderThanDays goes with expired' });
export type DeleteVouchers = z.infer<typeof deleteVouchersSchema>;

export const listBatchesSchema = pageSchema.extend({ tenantId: z.uuid().optional() });
export type ListBatches = z.infer<typeof listBatchesSchema>;

/** More cards for an existing group: same plan, reseller and outlet. */
export const addCardsSchema = z.object({
  quantity: z.number().int().min(1).max(2000),
  length: z.number().int().min(6).max(20).default(10),
  prefix: z.string().regex(/^\d{0,6}$/, 'Up to 6 digits: cards are numbers only').default(''),
});
export type AddCards = z.infer<typeof addCardsSchema>;

/** Extra gigabytes for the cards of a group that nobody has used yet. */
export const addDataSchema = z.object({ gigabytes: z.number().int().min(1).max(1000) });
export type AddData = z.infer<typeof addDataSchema>;
