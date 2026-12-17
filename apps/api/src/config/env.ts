import { z } from 'zod';

const list = (raw: string) =>
  raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  /** HS256 needs at least 32 bytes; a shorter secret stops the app at startup. */
  JWT_SECRET: z
    .string()
    .refine((s) => Buffer.byteLength(s) >= 32, 'JWT_SECRET must be at least 32 bytes (openssl rand -base64 32)'),
  /** How long a bearer token lives. The user is reloaded on every request, so a
   *  deactivated account stops working at once whatever this is. */
  TOKEN_TTL: z
    .string()
    .regex(/^[1-9]\d*(ms|s|m|h|d)$/, 'Use a number and a unit, such as 30m or 12h')
    .transform((v) => v as `${number}${'ms' | 's' | 'm' | 'h' | 'd'}`)
    .default('12h'),
  /** Shared counters across API instances (the customer app's login lockout). Unset: each instance counts alone, in its own memory. */
  REDIS_URL: z.string().regex(/^rediss?:\/\//, 'Use a redis:// or rediss:// URL').optional(),
  /** Comma-separated browser origins allowed to call the API. Empty: none. */
  CORS_ORIGINS: z.string().default('').transform(list),
  /** Enables POST /auth/bootstrap while no super admin exists. Unset: disabled. */
  BOOTSTRAP_TOKEN: z.string().min(24).optional(),
  /** Private bucket for uploaded payment receipts. Required in production (Cloud Run has no durable disk). */
  RECEIPTS_BUCKET: z.string().min(3).optional(),
  /** Development only: keep receipts in a local directory instead. */
  RECEIPTS_DIR: z.string().min(1).optional(),
  /**
   * Reads receipt and statement screenshots. 'vision' is Google Cloud Vision (the runtime account needs the
   * Vision API enabled and serviceusage access). 'tesseract' needs the program installed (the image has it when
   * built with WITH_OCR=true). 'none': a person reads every receipt.
   */
  OCR_ENGINE: z.enum(['none', 'vision', 'tesseract']).default('none'),
  VISION_LANGUAGE_HINTS: z.string().regex(/^[a-z]{2,3}(,[a-z]{2,3})*$/, 'Language codes joined by commas, such as ar,en').default('ar,en'),
  TESSERACT_LANGUAGES: z.string().regex(/^[a-z]{3}(\+[a-z]{3})*$/, 'Language codes joined by +, such as eng+ara').default('eng+ara'),
  /** Encrypts the passwords stored for managing routers: 32 random bytes, base64. Required in production. */
  SECRET_ENCRYPTION_KEY: z
    .string()
    .refine((k) => Buffer.from(k, 'base64').length === 32, 'SECRET_ENCRYPTION_KEY must be 32 bytes, base64 (openssl rand -base64 32)')
    .optional(),
  /** For the router set-up script (see docs/devices.md). All optional: a missing one shows as a <placeholder>. */
  WG_HUB_PUBLIC_KEY: z.string().regex(/^[A-Za-z0-9+/]{43}=$/, 'A WireGuard public key is 44 base64 characters').optional(),
  /** host:port the routers dial to reach the hub. */
  WG_HUB_ENDPOINT: z.string().regex(/^[A-Za-z0-9.-]+:\d{1,5}$/, 'Use host:port, such as hub.example.com:51820').optional(),
  /** The hub's address inside the tunnel. */
  WG_HUB_TUNNEL_IP: z.ipv4().optional(),
  /** Where the provider-facing web app serves a provider's public store, e.g. https://app.example.com/store (the slug is appended). Unset: the store widget shows plans without a buy link. */
  STORE_BASE_URL: z.url({ protocol: /^https?$/ }).optional(),
  /** Where the customer portal is served, e.g. https://portal.example.com (a provider's page is /portal/<slug> under it). Cards printed with a QR code open that page. Unset: the QR code holds the card number instead. */
  PORTAL_BASE_URL: z.url({ protocol: /^https?$/ }).optional(),
  /** This API's public address, used in the store widget script. Unset: taken from the request. */
  PUBLIC_API_URL: z.url({ protocol: /^https?$/ }).optional(),
  /** Remote Winbox: the hub's public name or address, and the port range it forwards from. Unset: remote access cannot be switched on. */
  WINBOX_PUBLIC_HOST: z.string().regex(/^[A-Za-z0-9.-]+$/, 'A host name or address').optional(),
  WINBOX_PORT_MIN: z.coerce.number().int().min(1024).max(65535).default(20000),
  WINBOX_PORT_MAX: z.coerce.number().int().min(1024).max(65535).default(29999),
  /** Where FreeRADIUS listens inside the tunnel. Defaults to the hub. */
  RADIUS_SERVER_TUNNEL_IP: z.ipv4().optional(),
})
  .refine((e) => e.NODE_ENV !== 'production' || !!e.RECEIPTS_BUCKET, {
    path: ['RECEIPTS_BUCKET'],
    message: 'RECEIPTS_BUCKET is required in production',
  })
  .refine((e) => e.NODE_ENV !== 'production' || !!e.SECRET_ENCRYPTION_KEY, {
    path: ['SECRET_ENCRYPTION_KEY'],
    message: 'SECRET_ENCRYPTION_KEY is required in production',
  });

export type Env = z.infer<typeof envSchema>;

/** Parses the environment, naming every problem at once. Throws at startup, not at the first request. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.') || 'env'}: ${i.message}`);
    throw new Error(`Invalid environment:\n  ${problems.join('\n  ')}`);
  }
  return parsed.data;
}
