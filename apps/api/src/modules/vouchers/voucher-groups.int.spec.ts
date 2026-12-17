import { execSync } from 'node:child_process';
import { PrismaClient } from '@app/database';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuthUser } from '../auth/auth-user.js';
import { VouchersService } from './vouchers.service.js';

// Needs a real Postgres: TEST_DATABASE_URL=postgresql://postgres:pw@localhost:5432/postgres
const PG = process.env.TEST_DATABASE_URL;
const DB_NAME = 'radius_groups_test';
const MIB = 1_048_576n;

describe.skipIf(!PG)('voucher groups', () => {
  let db: PrismaClient;
  let svc: VouchersService;
  let admin: AuthUser;
  let reseller: AuthUser;
  let tenantId: string;
  let planId: string;

  beforeAll(async () => {
    const root = new PrismaClient({ adapter: new PrismaPg({ connectionString: PG }) });
    await root.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await root.$executeRawUnsafe(`CREATE DATABASE ${DB_NAME}`);
    await root.$disconnect();
    const u = new URL(PG!);
    u.pathname = `/${DB_NAME}`;
    execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: u.toString() }, stdio: 'pipe' });
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: u.toString() }) });
    tenantId = (await db.tenant.create({ data: { slug: 'g', name: 'G' } })).id;
    planId = (await db.plan.create({ data: { tenantId, code: 'GB2', name: '2 GB', price: '1', downKbps: 1024, upKbps: 512, validitySeconds: 86_400, dataMiB: 2048, radiusGroup: 'plan_gb2' } })).id;
    const audit = { record: async () => undefined };
    const limits = { assertRoom: async () => undefined };
    const plans = { find: async () => db.plan.findUniqueOrThrow({ where: { id: planId } }) };
    svc = new VouchersService(db as never, audit as never, limits as never, plans as never);
    const base = { locale: 'en', email: 'a@b.c', permissions: null, resellerId: null };
    admin = { ...base, id: '00000000-0000-4000-8000-000000000001', tenantId, role: 'ADMIN' };
    reseller = { ...base, id: '00000000-0000-4000-8000-000000000002', tenantId, role: 'RESELLER', resellerId: '00000000-0000-4000-8000-000000000003' };
  }, 180_000);
  afterAll(() => db?.$disconnect());

  const usage = async (u: string) => (await db.voucherUsage.findUniqueOrThrow({ where: { username: u } })).closedOctets;

  it('lists, adds cards, tops up and resets, touching only cards nobody has used or sold', async () => {
    const made = await svc.createBatch(admin, { planId, quantity: 6, layout: 'A4', length: 10, prefix: '' });
    expect(made.codes.every((c) => /^\d{10}$/.test(c))).toBe(true);
    const [fresh1, fresh2, sold, active, finished, off] = made.codes as [string, string, string, string, string, string];
    await db.voucher.update({ where: { username: sold }, data: { soldAt: new Date() } });
    await db.voucher.update({ where: { username: active }, data: { status: 'ACTIVE', soldAt: new Date(), activatedAt: new Date() } });
    await db.voucher.update({ where: { username: finished }, data: { status: 'DEPLETED', soldAt: new Date(), activatedAt: new Date() } });
    await db.voucher.update({ where: { username: off }, data: { status: 'DISABLED' } });
    await db.voucherUsage.update({ where: { username: active }, data: { closedOctets: 500n * MIB } });
    await db.voucherUsage.update({ where: { username: fresh2 }, data: { closedOctets: 7n } });
    await db.radcheck.create({ data: { username: off, attribute: 'Auth-Type', op: ':=', value: 'Reject' } });

    // list
    const list = await svc.listBatches(admin, { limit: 10 });
    const row = list.items.find((b) => b.id === made.id)!;
    expect(row.planName).toBe('2 GB');
    expect(row.sold).toBe(3);
    expect(row.counts).toMatchObject({ UNUSED: 3, ACTIVE: 1, DEPLETED: 1, DISABLED: 1 });

    // add cards
    const more = await svc.addToBatch(admin, made.id, { quantity: 2, length: 10, prefix: '' });
    expect(more.added).toBe(2);
    expect((await db.voucherBatch.findUniqueOrThrow({ where: { id: made.id } })).quantity).toBe(8);
    expect(await db.voucher.count({ where: { batchId: made.id } })).toBe(8);

    // add data: 3 gigabytes only to never-activated UNUSED cards (fresh1, fresh2, sold, and the 2 new ones), not active/finished/disabled
    const top = await svc.addDataToBatch(admin, made.id, { gigabytes: 3 });
    expect(top).toMatchObject({ topped: 5, skipped: 3 });
    expect(await usage(fresh1)).toBe(-3n * 1024n * MIB);
    expect(await usage(sold)).toBe(-3n * 1024n * MIB);
    expect(await usage(fresh2)).toBe(7n - 3n * 1024n * MIB);
    expect(await usage(active)).toBe(500n * MIB);
    expect(await usage(finished)).toBe(0n);

    // reset: never-sold, never-used cards (fresh1, fresh2, off, and the 2 new ones) go back to new; sold/active/finished stay
    const rs = await svc.resetBatch(admin, made.id);
    expect(rs).toMatchObject({ reset: 5, skipped: 3 });
    expect(await usage(fresh1)).toBe(0n);
    expect(await usage(fresh2)).toBe(0n);
    expect(await usage(sold)).toBe(-3n * 1024n * MIB); // sold: untouched
    expect(await usage(active)).toBe(500n * MIB);
    const offNow = await db.voucher.findUniqueOrThrow({ where: { username: off } });
    expect(offNow.status).toBe('UNUSED');
    expect(await db.radcheck.findMany({ where: { username: off } })).toMatchObject([{ attribute: 'Cleartext-Password', value: off }]);
    expect(await db.radusergroup.count({ where: { username: off, groupname: 'plan_gb2' } })).toBe(1);
    expect((await db.voucher.findUniqueOrThrow({ where: { username: active } })).status).toBe('ACTIVE');
    expect((await db.voucher.findUniqueOrThrow({ where: { username: finished } })).status).toBe('DEPLETED');
  }, 60_000);

  it('deletes a group: never-sold and finished cards go, sold and in-use cards stay, and the group goes only when empty', async () => {
    const made = await svc.createBatch(admin, { planId, quantity: 4, layout: 'A4', length: 10, prefix: '' });
    const [fresh, sold, active, finished] = made.codes as [string, string, string, string];
    await db.voucher.update({ where: { username: sold }, data: { soldAt: new Date() } });
    await db.voucher.update({ where: { username: active }, data: { status: 'ACTIVE', soldAt: new Date(), activatedAt: new Date() } });
    await db.voucher.update({ where: { username: finished }, data: { status: 'DEPLETED', soldAt: new Date(), activatedAt: new Date() } });

    const first = await svc.deleteBatch(admin, made.id);
    expect(first).toMatchObject({ deleted: 2, skipped: 2, groupRemoved: false });
    expect((await db.voucher.findUniqueOrThrow({ where: { username: fresh } })).deletedAt).not.toBeNull();
    expect((await db.voucher.findUniqueOrThrow({ where: { username: finished } })).deletedAt).not.toBeNull();
    expect(await db.radcheck.count({ where: { username: { in: [fresh, finished] } } })).toBe(0);
    expect((await db.voucher.findUniqueOrThrow({ where: { username: sold } })).deletedAt).toBeNull();
    expect((await db.voucher.findUniqueOrThrow({ where: { username: active } })).deletedAt).toBeNull();
    expect(await db.radcheck.count({ where: { username: { in: [sold, active] } } })).toBe(2);
    expect(await db.voucherBatch.count({ where: { id: made.id } })).toBe(1);

    // once the sold card is gone from circulation (finished), a second delete empties and removes the group
    await db.voucher.updateMany({ where: { username: { in: [sold, active] } }, data: { status: 'EXPIRED' } });
    expect(await svc.deleteBatch(admin, made.id)).toMatchObject({ deleted: 2, skipped: 0, groupRemoved: true });
    expect(await db.voucherBatch.count({ where: { id: made.id } })).toBe(0);
    await expect(svc.deleteBatch(admin, made.id)).rejects.toThrow();
  }, 60_000);

  it('does not list a group that has no cards left', async () => {
    await db.voucherBatch.create({ data: { tenantId, planId, quantity: 3, layout: 'A4', status: 'READY', createdBy: admin.id } });
    const ids = (await svc.listBatches(admin, { limit: 50 })).items.map((b) => b.id);
    const empty = await db.voucherBatch.findMany({ where: { tenantId }, select: { id: true } });
    for (const b of empty) if (!(await db.voucher.count({ where: { batchId: b.id, deletedAt: null } }))) expect(ids).not.toContain(b.id);
  }, 60_000);

  it('deletes old cards with letters in them, but never a sold or in-use one', async () => {
    const mk = async (username: string, data: object = {}) => {
      await db.voucher.create({ data: { tenantId, planId, username, ...data } });
      await db.radcheck.create({ data: { username, attribute: 'Cleartext-Password', op: ':=', value: username } });
    };
    await mk('OLDLETTER1');
    await mk('OLD2LETTER');
    await mk('OLDSOLD11', { soldAt: new Date() });
    await mk('OLDLIVE22', { status: 'ACTIVE', soldAt: new Date(), activatedAt: new Date() });
    await mk('1234567890');
    const r = await svc.remove(admin, { lettered: true } as never);
    expect(r.deleted).toBe(2);
    expect(r.skipped.map((x) => x.code).sort()).toEqual(['OLDLIVE22', 'OLDSOLD11']);
    expect((await db.voucher.findUniqueOrThrow({ where: { username: 'OLDLETTER1' } })).deletedAt).not.toBeNull();
    expect(await db.radcheck.count({ where: { username: 'OLDLETTER1' } })).toBe(0);
    expect((await db.voucher.findUniqueOrThrow({ where: { username: '1234567890' } })).deletedAt).toBeNull(); // numbers stay
    expect((await db.voucher.findUniqueOrThrow({ where: { username: 'OLDLIVE22' } })).deletedAt).toBeNull();
  }, 60_000);

  it('keeps a reseller out of these actions', async () => {
    const made = await svc.createBatch(admin, { planId, quantity: 1, layout: 'A4', length: 10, prefix: '' });
    await expect(svc.resetBatch(reseller, made.id)).rejects.toThrow();
    await expect(svc.addDataToBatch(reseller, made.id, { gigabytes: 1 })).rejects.toThrow();
    await expect(svc.addToBatch(reseller, made.id, { quantity: 1, length: 10, prefix: '' })).rejects.toThrow();
    await expect(svc.deleteBatch(reseller, made.id)).rejects.toThrow();
  });
});
