import { z } from 'zod';
import { dayParam } from '../../common/khartoum.js';
import { moneySchema } from '../../common/money.js';
import { pageSchema } from '../../common/pagination.js';

export const openShiftSchema = z.object({
  /** The cash in the till at the start. */
  openingFloat: moneySchema.default('0'),
  notes: z.string().trim().max(300).optional(),
});
export type OpenShift = z.infer<typeof openShiftSchema>;

export const closeShiftSchema = z.object({
  /** The cash counted in the till at the end. */
  countedCash: moneySchema,
  notes: z.string().trim().max(300).optional(),
});
export type CloseShift = z.infer<typeof closeShiftSchema>;

export const listShiftsSchema = pageSchema.extend({
  tenantId: z.uuid().optional(),
  status: z.enum(['OPEN', 'CLOSED']).optional(),
  /** Admins only: one cashier's shifts. */
  userId: z.uuid().optional(),
  /** Khartoum days, by when the shift opened. */
  from: dayParam.optional(),
  to: dayParam.optional(),
});
export type ListShifts = z.infer<typeof listShiftsSchema>;
