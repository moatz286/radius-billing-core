import { z } from 'zod';
import { moneySchema } from '../../common/money.js';
import { pageSchema } from '../../common/pagination.js';

/** Lowercase on purpose: the router sends the name as typed and the database compares exactly, so "Ali" and "ali" would be two logins. */
export const usernameSchema = z.string().trim().regex(/^[a-z0-9][a-z0-9._-]{2,39}$/, '3-40 characters: lowercase letters, digits and . _ - (starting with a letter or digit)');
export const passwordSchema = z.string().min(6).max(64).regex(/^[\x21-\x7e]+$/, 'Printable characters without spaces');
const macSchema = z.string().trim().regex(/^([0-9A-Fa-f]{2}[:-]?){5}[0-9A-Fa-f]{2}$/, 'Not a MAC address');
const text = (max: number) => z.string().trim().max(max);

export const createSubscriberSchema = z.object({
  tenantId: z.uuid().optional(),
  username: usernameSchema,
  /** Chosen by the operator, or generated and returned once. */
  password: passwordSchema.optional(),
  fullName: text(100).min(1),
  phone: text(30).optional(),
  address: text(200).optional(),
  notes: text(500).optional(),
  service: z.enum(['PPPOE', 'HOTSPOT']).default('PPPOE'),
  planId: z.uuid(),
  /** An admin may assign the subscriber to a reseller; a reseller's own subscribers always belong to them. */
  resellerId: z.uuid().optional(),
  staticIp: z.ipv4().optional(),
  boundMac: macSchema.optional(),
  /** Charge for the first period and start it now (needs an Idempotency-Key). With false the login stays closed until the first renewal. */
  activate: z.boolean().default(true),
  /** Renew from the customer's balance when the period ends. */
  autoRenew: z.boolean().default(false),
  /** One of the provider's subscriber groups. */
  groupId: z.uuid().optional(),
});
export type CreateSubscriber = z.infer<typeof createSubscriberSchema>;

export const updateSubscriberSchema = z
  .object({
    fullName: text(100).min(1),
    phone: text(30).nullable(),
    address: text(200).nullable(),
    notes: text(500).nullable(),
    staticIp: z.ipv4().nullable(),
    boundMac: macSchema.nullable(),
    /** Moves the subscriber to another plan at once, free of charge (admin only). Online sessions are ended so the new limits apply. */
    planId: z.uuid(),
    /** Hands the customer to a reseller, or back to the provider with null (admin only). */
    resellerId: z.uuid().nullable(),
    /** Renew one period from the customer's balance when it ends (never into debt). */
    autoRenew: z.boolean(),
    /** Puts the subscriber in a group, or takes them out with null. */
    groupId: z.uuid().nullable(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdateSubscriber = z.infer<typeof updateSubscriberSchema>;

/** A positive amount: what the customer paid in, or what they owe. */
const amountSchema = moneySchema.refine((v) => Number(v) > 0, 'The amount must be more than zero');
export const entrySchema = z.object({
  amount: amountSchema,
  note: text(200).optional(),
  /** How a top-up was paid. Cash counts in the cashier's till; a transfer does not. (Ignored for a debt.) */
  method: z.enum(['CASH', 'TRANSFER']).default('CASH'),
});
export type EntryBody = z.infer<typeof entrySchema>;

export const ledgerSchema = pageSchema;
export type LedgerQuery = z.infer<typeof ledgerSchema>;

export const renewSchema = z.object({
  /** How many periods (plan validity) to buy. */
  periods: z.number().int().min(1).max(36).default(1),
  /** Renew onto another plan; defaults to the current one. */
  planId: z.uuid().optional(),
  tender: z.object({ method: z.literal('CASH'), received: z.union([z.number(), z.string()]).transform(String).pipe(z.string().regex(/^\d{1,12}(\.\d{1,2})?$/)) }).optional(),
  /** Pay from the subscriber's own balance instead of taking cash. */
  payWith: z.literal('BALANCE').optional(),
  /** With payWith BALANCE: let the balance go below zero (the rest is recorded as debt). */
  allowDebt: z.boolean().default(false),
}).refine((v) => !(v.payWith && v.tender), { path: ['tender'], message: 'Cash and the balance cannot both pay' });
export type Renew = z.infer<typeof renewSchema>;

export const passwordBodySchema = z.object({ password: passwordSchema.optional() });
export type PasswordBody = z.infer<typeof passwordBodySchema>;

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
export const listSubscribersSchema = pageSchema.extend({
  tenantId: z.uuid().optional(),
  status: z.enum(['PENDING', 'ACTIVE', 'EXPIRED', 'DISABLED']).optional(),
  service: z.enum(['PPPOE', 'HOTSPOT']).optional(),
  planId: z.uuid().optional(),
  resellerId: z.uuid().optional(),
  /** Username, name or phone contains this, ignoring case. */
  q: z.string().trim().min(1).max(60).optional(),
  /** Online now (true) or not (false). */
  online: bool.optional(),
  /** Owing money (true) or not (false). */
  debtors: bool.optional(),
  /** Set to renew automatically (true) or not (false). */
  autoRenew: bool.optional(),
  groupId: z.uuid().optional(),
  /** true: only subscribers in no group. */
  ungrouped: bool.optional(),
  /** Active, and the paid period ends within this many days. */
  expiringInDays: z.coerce.number().int().min(1).max(365).optional(),
});
export type ListSubscribers = z.infer<typeof listSubscribersSchema>;

export const BULK_MAX = 500;
export const trashListSchema = pageSchema.extend({ tenantId: z.uuid().optional(), q: z.string().trim().min(1).max(60).optional() });
export type TrashList = z.infer<typeof trashListSchema>;
/** Which trashed subscribers: these ids, or with `all` everything in the trash (purge only). */
export const trashActionSchema = z
  .object({ tenantId: z.uuid().optional(), ids: z.array(z.uuid()).min(1).max(BULK_MAX).optional(), all: z.literal(true).optional() })
  .refine((v) => !!v.ids !== !!v.all, { path: ['ids'], message: 'Give either ids or all, not both and not neither' });
export type TrashAction = z.infer<typeof trashActionSchema>;

export const summarySubscribersSchema = z.object({ tenantId: z.uuid().optional() });
export type SummarySubscribers = z.infer<typeof summarySubscribersSchema>;

export const expirySchema = z.object({
  /** The new end of the paid period. In the past, the account expires now; in the future, it is open until then (and a never-paid one is opened free of charge). */
  expiresAt: z.coerce.date().min(new Date('2020-01-01'), 'Too far in the past').max(new Date('2100-01-01'), 'Too far ahead'),
});
export type SetExpiry = z.infer<typeof expirySchema>;

const bulkFilter = listSubscribersSchema.omit({ limit: true, cursor: true, tenantId: true });
export const bulkSchema = z
  .object({
    action: z.enum(['renew', 'disconnect', 'disable', 'enable', 'changePlan', 'assignReseller', 'setExpiry', 'delete', 'addBalance', 'addDebt', 'setAutoRenew', 'assignGroup']),
    tenantId: z.uuid().optional(),
    /** Either these subscribers... */
    ids: z.array(z.uuid()).min(1).max(BULK_MAX).optional(),
    /** ...or everyone the list filters select (at most 500). */
    filter: bulkFilter.optional(),
    periods: z.number().int().min(1).max(36).optional(),
    planId: z.uuid().optional(),
    resellerId: z.uuid().nullable().optional(),
    expiresAt: z.coerce.date().optional(),
    payWith: z.literal('BALANCE').optional(),
    allowDebt: z.boolean().optional(),
    amount: amountSchema.optional(),
    note: text(200).optional(),
    method: z.enum(['CASH', 'TRANSFER']).optional(),
    /** For setAutoRenew. */
    enabled: z.boolean().optional(),
    /** For assignGroup: null takes them out of their group. */
    groupId: z.uuid().nullable().optional(),
  })
  .superRefine((v, ctx) => {
    const need = (ok: boolean, path: string, message: string) => ok || ctx.addIssue({ code: 'custom', path: [path], message });
    need(!!v.ids !== !!v.filter, 'ids', 'Give either ids or filter, not both and not neither');
    if (v.action === 'changePlan') need(!!v.planId, 'planId', 'planId is required');
    if (v.action === 'assignReseller') need(v.resellerId !== undefined, 'resellerId', 'resellerId is required (null for the provider)');
    if (v.action === 'assignGroup') need(v.groupId !== undefined, 'groupId', 'groupId is required (null for no group)');
    if (v.action === 'setAutoRenew') need(v.enabled !== undefined, 'enabled', 'enabled is required');
    if (v.action === 'setExpiry') need(!!v.expiresAt, 'expiresAt', 'expiresAt is required');
    if (v.action === 'addBalance' || v.action === 'addDebt') need(!!v.amount, 'amount', 'amount is required');
  });
export type Bulk = z.infer<typeof bulkSchema>;

const mib = z.number().int().min(0).max(100_000_000);
const secs = z.number().int().min(0).max(100_000_000);
const atLeastOne = (v: Record<string, unknown>) => Object.values(v).some((x) => typeof x === 'number');

/** Consumption recorded by hand: what the customer already used (before moving here, a correction). Counts against this period's caps. */
export const usageSchema = z
  .object({ mode: z.enum(['add', 'set']).default('add'), usedMiB: mib.optional(), usedSeconds: secs.optional() })
  .refine(atLeastOne, 'Give usedMiB or usedSeconds');
export type UsageBody = z.infer<typeof usageSchema>;

/** Extra data or time on top of the plan for the rest of this period (gone at the next renewal). */
export const quotaSchema = z.object({ extraMiB: mib.optional(), extraSeconds: secs.optional() }).refine(atLeastOne, 'Give extraMiB or extraSeconds');
export type QuotaBody = z.infer<typeof quotaSchema>;

export const buyAddOnSchema = z
  .object({
    addOnId: z.uuid(),
    tender: renewSchemaTender(),
    payWith: z.literal('BALANCE').optional(),
    allowDebt: z.boolean().default(false),
  })
  .refine((v) => !(v.payWith && v.tender), { path: ['tender'], message: 'Cash and the balance cannot both pay' });
export type BuyAddOn = z.infer<typeof buyAddOnSchema>;

function renewSchemaTender() {
  return z.object({ method: z.literal('CASH'), received: z.union([z.number(), z.string()]).transform(String).pipe(z.string().regex(/^\d{1,12}(\.\d{1,2})?$/)) }).optional();
}
