import { z } from 'zod';

const wgKey = z.string().trim().regex(/^[A-Za-z0-9+/]{43}=$/, 'A WireGuard public key is 44 base64 characters');

export const createNasSchema = z.object({
  tenantId: z.uuid().optional(),
  shortname: z.string().trim().min(1).max(60),
  /** The device's address inside the tunnel. This is what it sends RADIUS from, and what is used to reach it. */
  tunnelIp: z.ipv4(),
  wgPublicKey: wgKey,
  description: z.string().trim().max(200).optional(),
  /** RouterOS API login, when the platform manages this device. The password is stored encrypted. */
  apiUser: z.string().trim().min(1).max(60).optional(),
  apiPassword: z.string().min(1).max(200).optional(),
  apiPort: z.number().int().min(1).max(65535).default(8729),
}).refine((v) => !v.apiPassword || !!v.apiUser, { path: ['apiUser'], message: 'apiUser is required with apiPassword' });
export type CreateNas = z.infer<typeof createNasSchema>;

export const updateNasSchema = z
  .object({
    shortname: z.string().trim().min(1).max(60),
    description: z.string().trim().max(200).nullable(),
    apiUser: z.string().trim().min(1).max(60).nullable(),
    apiPassword: z.string().min(1).max(200).nullable(),
    apiPort: z.number().int().min(1).max(65535),
    wgPublicKey: wgKey,
    isActive: z.boolean(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdateNas = z.infer<typeof updateNasSchema>;

export const listNasSchema = z.object({
  tenantId: z.uuid().optional(),
  /** Only devices in this health state. */
  status: z.enum(['online', 'degraded', 'offline', 'unknown', 'disabled']).optional(),
  /** Matches the name, the tunnel address or the description, ignoring case. */
  q: z.string().trim().min(1).max(60).optional(),
});
export type ListNas = z.infer<typeof listNasSchema>;

export const summaryNasSchema = z.object({ tenantId: z.uuid().optional() });
export type SummaryNas = z.infer<typeof summaryNasSchema>;
