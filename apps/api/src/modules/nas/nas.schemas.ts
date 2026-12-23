import { z } from 'zod';
import { isRouterAdmin } from './provision.js';

const wgKey = z.string().trim().regex(/^[A-Za-z0-9+/]{43}=$/, 'A WireGuard public key is 44 base64 characters');

/** The set-up script makes this user read-only and reachable from the hub alone, so it must never be the owner's own login. */
const apiUser = z.string().trim().min(1).max(60).refine((v) => !isRouterAdmin(v), "Use a separate user for the platform, not the router's admin");

const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);

export const createNasSchema = z.object({
  tenantId: z.uuid().optional(),
  shortname: z.string().trim().min(1).max(60),
  /** The device's address inside the tunnel. This is what it sends RADIUS from, and what is used to reach it. Left out, the next free one is used. */
  tunnelIp: z.ipv4().optional(),
  /** Left out, the server makes the router's key pair and puts the private key in the script (shown once, never stored). */
  wgPublicKey: wgKey.optional(),
  description: z.string().trim().max(200).optional(),
  /** RouterOS API login. Left out, the server makes a read-only one and puts it in the script. The password is stored encrypted. */
  apiUser: apiUser.optional(),
  apiPassword: z.string().min(1).max(200).optional(),
  apiPort: z.number().int().min(1).max(65535).default(8729),
  /** One of the provider's device groups. */
  groupId: z.uuid().optional(),
  /** Where the device stands, for the map: both coordinates or neither. */
  latitude: lat.optional(),
  longitude: lng.optional(),
  address: z.string().trim().max(200).optional(),
})
  .refine((v) => !v.apiPassword || !!v.apiUser, { path: ['apiUser'], message: 'apiUser is required with apiPassword' })
  .refine((v) => (v.latitude === undefined) === (v.longitude === undefined), { path: ['latitude'], message: 'Give latitude and longitude together' });
export type CreateNas = z.infer<typeof createNasSchema>;

export const updateNasSchema = z
  .object({
    shortname: z.string().trim().min(1).max(60),
    description: z.string().trim().max(200).nullable(),
    apiUser: apiUser.nullable(),
    apiPassword: z.string().min(1).max(200).nullable(),
    apiPort: z.number().int().min(1).max(65535),
    wgPublicKey: wgKey,
    isActive: z.boolean(),
    /** A group, or null to take it out of its group. */
    groupId: z.uuid().nullable(),
    /** Both coordinates, or both null to take it off the map. */
    latitude: lat.nullable(),
    longitude: lng.nullable(),
    address: z.string().trim().max(200).nullable(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update')
  .refine((v) => (v.latitude === undefined) === (v.longitude === undefined) && (v.latitude === null) === (v.longitude === null), { path: ['latitude'], message: 'Give latitude and longitude together (or both null)' });
export type UpdateNas = z.infer<typeof updateNasSchema>;

export const listNasSchema = z.object({
  tenantId: z.uuid().optional(),
  /** Only devices in this health state. */
  status: z.enum(['online', 'degraded', 'offline', 'unknown', 'disabled']).optional(),
  /** Matches the name, the tunnel address or the description, ignoring case. */
  q: z.string().trim().min(1).max(60).optional(),
  groupId: z.uuid().optional(),
  /** true: only devices in no group. */
  ungrouped: z.stringbool().optional(),
});
export type ListNas = z.infer<typeof listNasSchema>;

export const summaryNasSchema = z.object({ tenantId: z.uuid().optional() });
export type SummaryNas = z.infer<typeof summaryNasSchema>;
