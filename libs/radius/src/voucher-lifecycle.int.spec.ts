import { execSync } from 'node:child_process';
import { PrismaClient } from '@app/database';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { provisionVouchers } from './provision.js';
import { activateVouchers, depleteVouchers, expireVouchers, runVoucherLifecycle } from './voucher-lifecycle.js';

// Needs a real Postgres: TEST_DATABASE_URL=postgresql://postgres:pw@pg:5432/radius_test
const PG = process.env.TEST_DATABASE_URL;
const DB_NAME = 'radius_lifecycle_test';
const HOUR = 3_600_000;

describe.skipIf(!PG)('voucher lifecycle', () => {
  let db: PrismaClient;
  let tenantId: string;
  let plan: { id: string };
  let macPlan: { id: string };
  let capped: { id: string };
  let seq = 0;
  const NOW = new Date();
  const ago = (h: number) => new Date(NOW.getTime() - h * HOUR);

  beforeAll(async () => {
    const admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: PG }) });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE ${DB_NAME}`);
    await admin.$disconnect();
    const u = new URL(PG!);
    u.pathname = `/${DB_NAME}`;
    execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: u.toString() }, stdio: 'pipe' });
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: u.toString() }) });
    tenantId = (await db.tenant.create({ data: { slug: 'lc', name: 'LC' } })).id;
    const base = { tenantId, price: '1', downKbps: 1024, upKbps: 512 };
    plan = await db.plan.create({ data: { ...base, code: 'DAY', name: 'Day', validitySeconds: 24 * 3600, radiusGroup: 'plan_day' } });
    macPlan = await db.plan.create({ data: { ...base, code: 'MAC', name: 'Mac', validitySeconds: 3600, macBind: true, radiusGroup: 'plan_mac' } });
    capped = await db.plan.create({ data: { ...base, code: 'CAP', name: 'Cap', validitySeconds: 7 * 24 * 3600, uptimeSeconds: 3600, dataMiB: 100, radiusGroup: 'plan_cap' } });
  }, 180_000);
  afterAll(() => db?.$disconnect());
  beforeEach(() => db.$executeRawUnsafe('TRUNCATE "Voucher", radacct, voucher_usage, radcheck, radusergroup RESTART IDENTITY'));

  async function voucher(p: { id: string }, status: 'UNUSED' | 'ACTIVE' | 'DISABLED' | 'EXPIRED' = 'UNUSED', extra: Record<string, unknown> = {}) {
    const username = `V${++seq}`.padEnd(8, 'X');
    await db.voucher.create({ data: { tenantId, planId: p.id, username, status, ...extra } });
    await provisionVouchers(db, [username], 'g');
    return username;
  }
  async function session(username: string, startedAgoHours: number, mac = 'AA:BB:CC:00:00:01') {
    seq++;
    await db.$executeRawUnsafe(
      `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, callingstationid) VALUES ($1,$1,$2,'10.200.1.2',$3,$4)`,
      `s${seq}`, username, ago(startedAgoHours), mac,
    );
  }
  const get = (username: string) => db.voucher.findUniqueOrThrow({ where: { username } });
  const check = (username: string, attribute: string) => db.radcheck.findFirst({ where: { username, attribute } });

  describe('activateVouchers', () => {
    it('starts the clock at the first login: ACTIVE, with an end date and an Expiration row', async () => {
      const code = await voucher(plan);
      await session(code, 5);
      await session(code, 1); // a later session does not move the start
      expect(await activateVouchers(db, { now: NOW })).toEqual({ activated: 1, more: false });
      const v = await get(code);
      expect(v.status).toBe('ACTIVE');
      expect(Math.abs(v.activatedAt!.getTime() - ago(5).getTime())).toBeLessThan(1000);
      expect(v.expiresAt!.getTime() - v.activatedAt!.getTime()).toBe(24 * HOUR);
      expect((await check(code, 'Expiration'))?.value).toMatch(/^[A-Z][a-z]{2} \d{2} \d{4} \d{2}:\d{2}:\d{2}$/);
    });

    it('leaves vouchers that were never used, disabled ones, and sessions outside the lookback', async () => {
      const unused = await voucher(plan);
      const disabled = await voucher(plan, 'DISABLED');
      const old = await voucher(plan);
      await session(disabled, 2);
      await session(old, 72); // three days ago, lookback is 48 hours
      expect((await activateVouchers(db, { now: NOW })).activated).toBe(0);
      expect((await get(unused)).status).toBe('UNUSED');
      expect((await get(disabled)).status).toBe('DISABLED');
      expect((await get(old)).status).toBe('UNUSED');
    });

    it('binds a device-locked plan to the device that logged in', async () => {
      const code = await voucher(macPlan);
      await session(code, 1, 'de:ad:be:ef:00:09');
      await activateVouchers(db, { now: NOW });
      expect((await get(code)).boundMac).toBe('de:ad:be:ef:00:09');
      expect(await check(code, 'Calling-Station-Id')).toMatchObject({ op: '==', value: 'DE:AD:BE:EF:00:09' });
    });

    it('does not bind a plan that is not device-locked', async () => {
      const code = await voucher(plan);
      await session(code, 1);
      await activateVouchers(db, { now: NOW });
      expect((await get(code)).boundMac).toBeNull();
      expect(await check(code, 'Calling-Station-Id')).toBeNull();
    });

    it('is safe to repeat and never moves an end date that is already set', async () => {
      const code = await voucher(plan);
      await session(code, 3);
      await activateVouchers(db, { now: NOW });
      const first = await get(code);
      expect(await activateVouchers(db, { now: NOW })).toEqual({ activated: 0, more: false });
      expect((await get(code)).expiresAt).toEqual(first.expiresAt);
    });

    it('works through a backlog in batches and says when more remain', async () => {
      const codes = [];
      for (let i = 0; i < 5; i++) {
        const c = await voucher(plan);
        await session(c, 10 - i);
        codes.push(c);
      }
      expect(await activateVouchers(db, { now: NOW, batchSize: 2 })).toEqual({ activated: 2, more: true });
      expect(await activateVouchers(db, { now: NOW, batchSize: 2 })).toEqual({ activated: 2, more: true });
      expect(await activateVouchers(db, { now: NOW, batchSize: 2 })).toEqual({ activated: 1, more: false });
      expect(await db.voucher.count({ where: { status: 'ACTIVE' } })).toBe(5);
    });
  });

  describe('expireVouchers', () => {
    it('expires only active vouchers past their end date, and blocks them', async () => {
      const due = await voucher(plan, 'ACTIVE', { expiresAt: ago(1) });
      const notYet = await voucher(plan, 'ACTIVE', { expiresAt: new Date(NOW.getTime() + HOUR) });
      const disabled = await voucher(plan, 'DISABLED', { expiresAt: ago(1) });
      expect(await expireVouchers(db, { now: NOW })).toEqual({ expired: 1, more: false });
      expect((await get(due)).status).toBe('EXPIRED');
      expect((await check(due, 'Auth-Type'))?.value).toBe('Reject');
      expect((await get(notYet)).status).toBe('ACTIVE');
      expect(await check(notYet, 'Auth-Type')).toBeNull();
      expect((await get(disabled)).status).toBe('DISABLED');
      expect(await expireVouchers(db, { now: NOW })).toEqual({ expired: 0, more: false });
    });
  });

  describe('depleteVouchers', () => {
    const use = (username: string, octets: bigint, seconds: number) =>
      db.voucherUsage.update({ where: { username }, data: { closedOctets: octets, closedSeconds: seconds } });

    it('depletes on time, or on data, and blocks them', async () => {
      const byTime = await voucher(capped, 'ACTIVE');
      const byData = await voucher(capped, 'ACTIVE');
      const fine = await voucher(capped, 'ACTIVE');
      await use(byTime, 10n, 3600); // exactly the cap
      await use(byData, 100n * 1024n * 1024n, 10); // exactly 100 MiB
      await use(fine, 99n * 1024n * 1024n, 3599);
      expect(await depleteVouchers(db)).toEqual({ depleted: 2, more: false });
      expect((await get(byTime)).status).toBe('DEPLETED');
      expect((await get(byData)).status).toBe('DEPLETED');
      expect((await check(byData, 'Auth-Type'))?.value).toBe('Reject');
      expect((await get(fine)).status).toBe('ACTIVE');
    });

    it('never depletes an unlimited plan, however much was used', async () => {
      const code = await voucher(plan, 'ACTIVE');
      await use(code, 10n ** 12n, 10 ** 7);
      expect((await depleteVouchers(db)).depleted).toBe(0);
    });

    it('only touches active vouchers', async () => {
      const code = await voucher(capped, 'DISABLED');
      await use(code, 0n, 9999);
      expect((await depleteVouchers(db)).depleted).toBe(0);
      expect((await get(code)).status).toBe('DISABLED');
    });
  });

  describe('runVoucherLifecycle', () => {
    it('carries a voucher from first login to expiry in one pass when both are already due', async () => {
      const code = await voucher(macPlan); // valid for one hour
      await session(code, 30); // first login 30 hours ago
      const report = await runVoucherLifecycle(db, { now: NOW });
      expect(report).toEqual({ activated: 1, expired: 1, depleted: 0, subscribersExpired: 0, more: false });
      expect((await get(code)).status).toBe('EXPIRED');
    });
  });
});
