import { execSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PasswordHasher, TokenService } from '@nestjs/authentication';
import { DatabaseService, PrismaClient, type Role } from '@app/database';
import { PrismaPg } from '@prisma/adapter-pg';
import type { OcrEngine } from '@app/payments';
import { AppModule } from '../app.module.js';
import { OCR_ENGINE } from '../modules/payments/ocr.provider.js';
import { configureApp } from '../app.setup.js';

export const TEST_DB_URL = process.env.TEST_DATABASE_URL;
export const BOOTSTRAP_TOKEN = 'bootstrap-token-for-tests-0123456789';

export interface ApiResponse<T = any> {
  status: number;
  body: T;
}

export interface TestApp {
  app: INestApplication;
  db: DatabaseService;
  /** Calls the running app over HTTP. */
  call<T = any>(method: string, path: string, opts?: { token?: string; body?: unknown; raw?: { data: Buffer; type: string }; headers?: Record<string, string> }): Promise<ApiResponse<T>>;
  /** Like call, but returns the response bytes (for images). */
  download(path: string, opts?: { token?: string }): Promise<{ status: number; type: string | null; data: Buffer; headers: Headers }>;
  /** Creates a tenant. */
  tenant(slug?: string): Promise<{ id: string; slug: string }>;
  /** Creates a user with a known password and returns a bearer token for them. */
  user(o: { role: Role; tenantId?: string | null; resellerId?: string | null; email?: string }): Promise<{ id: string; email: string; token: string }>;
  /** Creates a reseller with a wallet and a RESELLER user for it. */
  reseller(o: { tenantId: string; balance?: string; creditLimit?: string; discountPct?: string; name?: string }): Promise<{ id: string; userId: string; token: string }>;
  /** Creates a plan through the API as the given admin and returns it. */
  plan(adminToken: string, o?: Record<string, unknown>): Promise<any>;
  close(): Promise<void>;
}

let counter = 0;
let ipCounter = 0;
const PASSWORD = 'correct-horse-battery-staple';
export const TEST_PASSWORD = PASSWORD;

/**
 * Boots the real AppModule against a fresh, fully migrated database (dropped
 * and recreated, so a failed earlier run leaves nothing behind) and serves it
 * on a random port.
 */
export async function startTestApp(dbName: string, opts: { reuse?: boolean; ocr?: OcrEngine } = {}): Promise<TestApp> {
  // reuse: the database already exists and something else (FreeRADIUS) is connected to it, so
  // it must not be dropped. Migrating is still safe: it only applies what is missing.
  if (!opts.reuse) {
    const admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: TEST_DB_URL }) });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE ${dbName}`);
    await admin.$disconnect();
  }
  const u = new URL(TEST_DB_URL!);
  u.pathname = `/${dbName}`;
  execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: u.toString() }, stdio: 'pipe' });

  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: u.toString(),
    JWT_SECRET: 'test-secret-test-secret-test-secret-0123',
    BOOTSTRAP_TOKEN,
    TOKEN_TTL: '1h',
    RECEIPTS_DIR: mkdtempSync(join(tmpdir(), 'receipts-')),
    SECRET_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
  });

  const hasher = new PasswordHasher({ logN: 10 }); // the default cost is ~0.3 s per hash
  const builder = Test.createTestingModule({ imports: [AppModule] }).overrideProvider(PasswordHasher).useValue(hasher);
  if (opts.ocr) builder.overrideProvider(OCR_ENGINE).useValue(opts.ocr);
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication();
  configureApp(app, { CORS_ORIGINS: [] });
  await app.listen(0, '127.0.0.1');
  const baseUrl = await app.getUrl();
  const db = app.get(DatabaseService);

  const call: TestApp['call'] = async (method, path, opts = {}) => {
    const res = await fetch(baseUrl + path, {
      method,
      headers: {
        // A different client address per call, as real customers have; a test that
        // checks rate limiting pins one with its own x-forwarded-for header.
        'x-forwarded-for': `10.${(++ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`,
        ...(opts.body !== undefined && { 'content-type': 'application/json' }),
        ...(opts.raw && { 'content-type': opts.raw.type }),
        ...(opts.token && { authorization: `Bearer ${opts.token}` }),
        ...opts.headers,
      },
      body: opts.raw ? new Uint8Array(opts.raw.data) : opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    return { status: res.status, body: body as any };
  };

  const download: TestApp['download'] = async (path, opts = {}) => {
    const res = await fetch(baseUrl + path, {
      headers: { 'x-forwarded-for': `10.${(++ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`, ...(opts.token && { authorization: `Bearer ${opts.token}` }) },
    });
    return { status: res.status, type: res.headers.get('content-type'), data: Buffer.from(await res.arrayBuffer()), headers: res.headers };
  };

  const self: TestApp = {
    app,
    db,
    call,
    download,
    async tenant(slug = `t${++counter}`) {
      const t = await db.tenant.create({ data: { slug, name: `Tenant ${slug}` } });
      return { id: t.id, slug: t.slug };
    },
    async user(o) {
      const email = o.email ?? `u${++counter}-${Date.now()}@example.test`;
      const created = await db.user.create({
        data: {
          role: o.role,
          tenantId: o.tenantId ?? null,
          resellerId: o.resellerId ?? null,
          email,
          passwordHash: await hasher.hash(PASSWORD),
        },
      });
      // Mint the token directly: the sign-in route is rate-limited (as it should be), and
      // the tests that care about signing in call it themselves.
      const issued = await app.get(TokenService).issue(created.id, { method: 'password' });
      return { id: created.id, email, token: issued.accessToken };
    },
    async reseller(o) {
      const id = randomUUID();
      await db.reseller.create({
        data: {
          id,
          tenantId: o.tenantId,
          path: `/${id}/`,
          name: o.name ?? `Reseller ${++counter}`,
          balance: o.balance ?? '0',
          creditLimit: o.creditLimit ?? '0',
          discountPct: o.discountPct ?? '0',
        },
      });
      const u = await self.user({ role: 'RESELLER', tenantId: o.tenantId, resellerId: id });
      return { id, userId: u.id, token: u.token };
    },
    async plan(adminToken, o = {}) {
      const res = await call('POST', '/plans', {
        token: adminToken,
        body: { code: `P${++counter}`, name: 'Plan', price: '1000', validitySeconds: 86_400, downKbps: 2048, upKbps: 512, ...o },
      });
      if (res.status !== 201) throw new Error(`test plan failed: ${res.status} ${JSON.stringify(res.body)}`);
      return res.body;
    },
    async close() {
      await app.close();
    },
  };
  return self;
}
