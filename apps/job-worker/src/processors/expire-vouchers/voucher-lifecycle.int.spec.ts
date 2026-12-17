import { execSync } from 'node:child_process';
import { DatabaseService, PrismaClient } from '@app/database';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { VoucherLifecycleService } from './voucher-lifecycle.service.js';

// Needs a real Postgres: TEST_DATABASE_URL=postgresql://postgres:pw@pg:5432/radius_test
const PG = process.env.TEST_DATABASE_URL;
const DB_NAME = 'radius_lifecycle_job_test';

describe.skipIf(!PG)('VoucherLifecycleService', () => {
  let admin: PrismaClient;
  let db: DatabaseService;
  const saved = { ...process.env };

  beforeAll(async () => {
    admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: PG }) });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE ${DB_NAME}`);
    const u = new URL(PG!);
    u.pathname = `/${DB_NAME}`;
    process.env.DATABASE_URL = u.toString();
    execSync('npx prisma migrate deploy', { env: process.env, stdio: 'pipe' });
    db = new DatabaseService();
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect();
    await admin?.$disconnect();
    process.env = saved;
  });

  it('activates a used voucher, expires an old one and depletes a spent one, in a single run', async () => {
    const tenant = await db.tenant.create({ data: { slug: 'job', name: 'Job' } });
    const mk = (code: string, extra: object = {}) =>
      db.plan.create({ data: { tenantId: tenant.id, code, name: code, price: '1', validitySeconds: 3600, downKbps: 1024, upKbps: 512, radiusGroup: `plan_${code}`, ...extra } });
    const plain = await mk('PLAIN');
    const capped = await mk('CAPPED', { uptimeSeconds: 600 });
    const v = (planId: string, username: string, extra: object = {}) =>
      db.voucher.create({ data: { tenantId: tenant.id, planId, username, ...extra } });
    await v(plain.id, 'FRESHUSED'); // will have a session
    await v(plain.id, 'OLDACTIVE', { status: 'ACTIVE', activatedAt: new Date(Date.now() - 7200_000), expiresAt: new Date(Date.now() - 3600_000) });
    await v(capped.id, 'SPENT', { status: 'ACTIVE', activatedAt: new Date(), expiresAt: new Date(Date.now() + 3600_000) });
    await db.voucherUsage.createMany({ data: [{ username: 'SPENT', closedSeconds: 600 }, { username: 'OLDACTIVE' }] });
    await db.$executeRawUnsafe(
      `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime) VALUES ('a','a','FRESHUSED','10.200.1.2', now() - interval '10 minutes')`,
    );

    const r = await new VoucherLifecycleService(db).run();
    expect(r).toEqual({ activated: 1, expired: 1, depleted: 1, subscribersExpired: 0, more: false });
    expect((await db.voucher.findUniqueOrThrow({ where: { username: 'FRESHUSED' } })).status).toBe('ACTIVE');
    expect((await db.voucher.findUniqueOrThrow({ where: { username: 'OLDACTIVE' } })).status).toBe('EXPIRED');
    expect((await db.voucher.findUniqueOrThrow({ where: { username: 'SPENT' } })).status).toBe('DEPLETED');
  });

  it('keeps going while a backlog remains, up to the round limit', async () => {
    process.env.VOUCHER_LIFECYCLE_BATCH = '10';
    const tenant = await db.tenant.findFirstOrThrow({ where: { slug: 'job' } });
    const plan = await db.plan.findFirstOrThrow({ where: { code: 'PLAIN' } });
    await db.voucher.createMany({
      data: Array.from({ length: 35 }, (_, i) => ({ tenantId: tenant.id, planId: plan.id, username: `DUE${i}`, status: 'ACTIVE' as const, expiresAt: new Date(Date.now() - 1000) })),
    });
    const r = await new VoucherLifecycleService(db).run();
    expect(r.expired).toBe(35);
    expect(r.more).toBe(false);
    delete process.env.VOUCHER_LIFECYCLE_BATCH;
  });

  it('refuses bad settings instead of guessing', async () => {
    process.env.VOUCHER_LIFECYCLE_BATCH = '1';
    await expect(new VoucherLifecycleService(db).run()).rejects.toThrow('VOUCHER_LIFECYCLE_BATCH');
    delete process.env.VOUCHER_LIFECYCLE_BATCH;
  });
});
