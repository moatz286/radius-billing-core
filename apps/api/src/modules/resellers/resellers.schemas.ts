import { z } from 'zod';
import { moneySchema } from '../../common/money.js';

const percent = z
  .union([z.number(), z.string()])
  .transform(String)
  .pipe(z.string().regex(/^\d{1,3}(\.\d{1,2})?$/, 'Use a percentage with at most 2 decimals'))
  .refine((s) => Number(s) <= 100, 'At most 100');

export const createResellerSchema = z.object({
  tenantId: z.uuid().optional(),
  name: z.string().trim().min(1).max(120),
  phone: z.string().trim().min(5).max(30).optional(),
  parentId: z.uuid().optional(),
  creditLimit: moneySchema.default('0'),
  discountPct: percent.default('0'),
  /** The login for this reseller's staff. */
  user: z.object({
    email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
    password: z.string().min(12, 'Use at least 12 characters').max(1024),
  }),
});
export type CreateReseller = z.infer<typeof createResellerSchema>;

export const updateResellerSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    phone: z.string().trim().min(5).max(30).nullable(),
    creditLimit: moneySchema,
    discountPct: percent,
    isActive: z.boolean(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdateReseller = z.infer<typeof updateResellerSchema>;

export const listResellersSchema = z.object({ tenantId: z.uuid().optional() });
export type ListResellers = z.infer<typeof listResellersSchema>;
