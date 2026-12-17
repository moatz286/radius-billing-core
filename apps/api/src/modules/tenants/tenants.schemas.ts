import { z } from 'zod';

export const createTenantSchema = z.object({
  /** The portal address segment: lowercase letters, digits and hyphens. */
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9-]{1,38})[a-z0-9]$/, '3 to 40 characters: lowercase letters, digits and hyphens'),
  name: z.string().trim().min(1).max(120),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, 'A 3-letter currency code').default('SDG'),
  /** The provider's first administrator. */
  admin: z.object({
    email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
    password: z.string().min(12, 'Use at least 12 characters').max(1024),
  }),
});
export type CreateTenant = z.infer<typeof createTenantSchema>;

export const updateTenantSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/),
    status: z.enum(['ACTIVE', 'SUSPENDED']),
    /** Moves the provider to another platform owner (a super admin). Only its current owner may. */
    ownerId: z.uuid(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdateTenant = z.infer<typeof updateTenantSchema>;
