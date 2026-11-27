import { z } from 'zod';
import { normalizeDigits } from '@app/payments';
import { dayParam } from '../../common/khartoum.js';
import { pageSchema } from '../../common/pagination.js';
import { moneySchema } from '../../common/money.js';
import { signedMoneySchema } from '../../common/money.js';

/** An 11-digit Bankak Trx. ID. Arabic-Indic digits are accepted and converted. */
export const trxIdSchema = z
  .string()
  .trim()
  .transform(normalizeDigits)
  .pipe(z.string().regex(/^\d{11}$/, 'The Trx. ID has 11 digits'));

export const portalPurchaseSchema = z.object({
  planId: z.uuid(),
  /** Where the customer is connecting from, so the voucher can be applied after payment. */
  mac: z.string().trim().max(40).optional(),
  nasId: z.string().trim().max(60).optional(),
  ip: z.string().trim().max(45).optional(),
});
export type PortalPurchase = z.infer<typeof portalPurchaseSchema>;

export const topupSchema = z.object({ amount: moneySchema.refine((s) => Number(s) > 0, 'The amount must be above zero') });
export type Topup = z.infer<typeof topupSchema>;

export const receiptQuerySchema = z.object({ trxId: trxIdSchema });

export const listReceiptsSchema = pageSchema
  .extend({
    /** ALL returns every decision. Waiting receipts are listed oldest first (the queue); the others newest first. */
    decision: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'ALL']).default('PENDING'),
    tenantId: z.uuid().optional(),
    /** Khartoum days, by when the receipt was uploaded. */
    from: dayParam.optional(),
    to: dayParam.optional(),
    /** The Trx. ID the customer typed (11 digits; Arabic-Indic digits are accepted). */
    trxId: trxIdSchema.optional(),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { path: ['to'], message: 'to must not be before from' });
export type ListReceipts = z.infer<typeof listReceiptsSchema>;

export const rejectSchema = z.object({ reason: z.string().trim().min(3).max(300) });
export type Reject = z.infer<typeof rejectSchema>;

export const statementLinesSchema = z.object({
  tenantId: z.uuid().optional(),
  lines: z
    .array(
      z.object({
        /** The statement shows a date but no time. */
        postedOn: z.iso.date(),
        /** Signed: a credit is positive, a debit negative. */
        amount: signedMoneySchema,
        kind: z.enum(['TRANSFER', 'FEE']).default('TRANSFER'),
        trxId: trxIdSchema.nullable().default(null),
        description: z.string().trim().min(1).max(300),
      }),
    )
    .min(1)
    .max(200),
});
export type StatementLines = z.infer<typeof statementLinesSchema>;

export const paymentSettingsSchema = z
  .object({
    tenantId: z.uuid().optional(),
    /** The tenant's receiving BOK account, as printed on receipts. */
    toAccount: z.string().trim().regex(/^[\d\s]{8,30}$/, 'Digits and spaces only'),
    accountTitle: z.string().trim().min(1).max(120),
    autoSettleExactMatches: z.boolean(),
    referenceTtlMinutes: z.number().int().min(15).max(7 * 24 * 60),
  })
  .partial()
  .refine((v) => Object.keys(v).filter((k) => k !== 'tenantId').length > 0, 'Nothing to update');
export type PaymentSettings = z.infer<typeof paymentSettingsSchema>;
