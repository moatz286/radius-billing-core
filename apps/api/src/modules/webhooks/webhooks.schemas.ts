import { z } from 'zod';
import { pageSchema } from '../../common/pagination.js';

export const providerIdSchema = z.string().trim().min(1).max(40).toLowerCase();

export const setProviderSchema = z.object({
  tenantId: z.uuid().optional(),
  provider: providerIdSchema,
});
export type SetProvider = z.infer<typeof setProviderSchema>;

export const listCallbacksSchema = pageSchema.extend({
  tenantId: z.uuid().optional(),
  status: z.enum(['RECEIVED', 'VERIFIED', 'PROCESSED', 'REJECTED']).optional(),
});
export type ListCallbacks = z.infer<typeof listCallbacksSchema>;
