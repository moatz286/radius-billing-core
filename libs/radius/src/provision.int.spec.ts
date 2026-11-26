import { execSync } from 'node:child_process';
import { PrismaClient } from '@app/database';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PlanSpec } from './plan-rows.js';
import {
  bindMac,
  blockVouchers,
  deprovisionVouchers,
  provisionVouchers,
  removePlanGroup,
  setExpiration,
  syncPlanGroup,
  unblockVouchers,
} from './provision.js';

// Needs a real Postgres: TEST_DATABASE_URL=postgresql://postgres:pw@pg:5432/radius_test
const PG = process.env.TEST_DATABASE_URL;
const DB_NAME = 'radius_provision_test';

const plan: PlanSpec = { simultaneousUse: 1, uptimeSeconds: null, dataMiB: null, downKbps: 2048, upKbps: 512, idleTimeout: null, interimInterval: 300 };

describe.skipIf(!PG)('FreeRADIUS provisioning', () => {
  let db: PrismaClient;

  beforeAll(async () => {
    const admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: PG }) });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE ${DB_NAME}`);
    await admin.$disconnect();
    const u = new URL(PG!);
    u.pathname = `/${DB_NAME}`;
    execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: u.toString() }, stdio: 'pipe' });
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: u.toString() }) });
  }, 180_000);
  afterAll(() => db?.$disconnect());
  beforeEach(() =>
    db.$executeRawUnsafe('TRUNCATE radcheck, radreply, radusergroup, radgroupcheck, radgroupreply, voucher_usage RESTART IDENTITY'),
  );

  const rows = (t: 'radcheck' | 'radusergroup' | 'radgroupcheck' | 'radgroupreply', where: object) =>
    (db[t] as any).findMany({ where, orderBy: { id: 'asc' } });

  describe('syncPlanGroup', () => {
    it('writes the check and reply rows', async () => {
      await syncPlanGroup(db, 'plan_a', plan);
      expect((await rows('radgroupcheck', { groupname: 'plan_a' })).map((r: any) => [r.attribute, r.op, r.value])).toEqual([['Simultaneous-Use', ':=', '1']]);
      expect((await rows('radgroupreply', { groupname: 'plan_a' })).map((r: any) => r.attribute)).toEqual(['Mikrotik-Rate-Limit', 'Acct-Interim-Interval']);
    });
    it('replaces the old rows when the plan changes, and leaves other groups alone', async () => {
      await syncPlanGroup(db, 'plan_a', { ...plan, uptimeSeconds: 3600 });
      await syncPlanGroup(db, 'plan_b', plan);
      await syncPlanGroup(db, 'plan_a', { ...plan, uptimeSeconds: null, upKbps: 1024 });
      const a = await rows('radgroupcheck', { groupname: 'plan_a' });
      expect(a.map((r: any) => r.attribute)).toEqual(['Simultaneous-Use']);
      expect((await rows('radgroupreply', { groupname: 'plan_a' }))[0].value).toBe('1024k/2048k');
      expect(await rows('radgroupcheck', { groupname: 'plan_b' })).toHaveLength(1);
    });
    it('removePlanGroup deletes only that group', async () => {
      await syncPlanGroup(db, 'plan_a', plan);
      await syncPlanGroup(db, 'plan_b', plan);
      await removePlanGroup(db, 'plan_a');
      expect(await rows('radgroupcheck', { groupname: 'plan_a' })).toHaveLength(0);
      expect(await rows('radgroupcheck', { groupname: 'plan_b' })).toHaveLength(1);
    });
  });

  describe('provisionVouchers', () => {
    it('gives each voucher a password, a plan group and a zero usage row', async () => {
      await provisionVouchers(db, ['AAA111', 'BBB222'], 'plan_a');
      expect((await rows('radcheck', { username: 'AAA111' })).map((r: any) => [r.attribute, r.op, r.value])).toEqual([['Cleartext-Password', ':=', 'AAA111']]);
      expect((await rows('radusergroup', { username: 'BBB222' }))[0]).toMatchObject({ groupname: 'plan_a', priority: 1 });
      expect(await db.voucherUsage.findUnique({ where: { username: 'AAA111' } })).toMatchObject({ closedOctets: 0n, closedSeconds: 0 });
    });
    it('is safe to repeat, and never resets consumed usage', async () => {
      await provisionVouchers(db, ['AAA111'], 'plan_a');
      await db.voucherUsage.update({ where: { username: 'AAA111' }, data: { closedOctets: 5000n, closedSeconds: 90 } });
      await provisionVouchers(db, ['AAA111', 'AAA111'], 'plan_a');
      expect(await db.radcheck.count({ where: { username: 'AAA111' } })).toBe(1);
      expect(await db.radusergroup.count({ where: { username: 'AAA111' } })).toBe(1);
      expect(await db.voucherUsage.findUnique({ where: { username: 'AAA111' } })).toMatchObject({ closedOctets: 5000n, closedSeconds: 90 });
    });
    it('handles a large batch in a few statements', async () => {
      const names = Array.from({ length: 3000 }, (_, i) => `BATCH${String(i).padStart(5, '0')}`);
      await provisionVouchers(db, names, 'plan_a');
      expect(await db.radcheck.count()).toBe(3000);
      expect(await db.voucherUsage.count()).toBe(3000);
    });
  });

  describe('blocking, expiry and removal', () => {
    it('blocks and unblocks without touching the password', async () => {
      await provisionVouchers(db, ['AAA111'], 'plan_a');
      await blockVouchers(db, ['AAA111']);
      await blockVouchers(db, ['AAA111']); // repeatable
      const blocked = await rows('radcheck', { username: 'AAA111' });
      expect(blocked.map((r: any) => r.attribute).sort()).toEqual(['Auth-Type', 'Cleartext-Password']);
      expect(blocked.find((r: any) => r.attribute === 'Auth-Type').value).toBe('Reject');
      await unblockVouchers(db, ['AAA111']);
      expect((await rows('radcheck', { username: 'AAA111' })).map((r: any) => r.attribute)).toEqual(['Cleartext-Password']);
    });
    it('sets and moves the expiration', async () => {
      await provisionVouchers(db, ['AAA111'], 'plan_a');
      await setExpiration(db, ['AAA111'], new Date('2027-01-02T15:04:05Z'));
      await setExpiration(db, ['AAA111'], new Date('2027-03-04T01:02:03Z'));
      const e = await rows('radcheck', { username: 'AAA111', attribute: 'Expiration' });
      expect(e).toHaveLength(1);
      expect(e[0].value).toBe('Mar 04 2027 01:02:03');
    });
    it('binds a device in the router’s MAC format', async () => {
      await provisionVouchers(db, ['AAA111'], 'plan_a');
      await bindMac(db, 'AAA111', 'aa-bb-cc-dd-ee-ff');
      expect((await rows('radcheck', { username: 'AAA111', attribute: 'Calling-Station-Id' }))[0]).toMatchObject({ op: '==', value: 'AA:BB:CC:DD:EE:FF' });
    });
    it('deprovision removes the login but keeps the usage record', async () => {
      await provisionVouchers(db, ['AAA111', 'BBB222'], 'plan_a');
      await deprovisionVouchers(db, ['AAA111']);
      expect(await db.radcheck.count({ where: { username: 'AAA111' } })).toBe(0);
      expect(await db.radusergroup.count({ where: { username: 'AAA111' } })).toBe(0);
      expect(await db.voucherUsage.count({ where: { username: 'AAA111' } })).toBe(1);
      expect(await db.radcheck.count({ where: { username: 'BBB222' } })).toBe(1);
    });
    it('does nothing for an empty list', async () => {
      await expect(provisionVouchers(db, [], 'plan_a')).resolves.toBeUndefined();
      await expect(deprovisionVouchers(db, [])).resolves.toBeUndefined();
      await expect(unblockVouchers(db, [])).resolves.toBeUndefined();
    });
  });
});
