import { execSync } from 'node:child_process';
import { PrismaClient } from '@app/database';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuthUser } from '../auth/auth-user.js';
import { exportVouchersSchema, listVouchersSchema, voucherSummarySchema } from './vouchers.schemas.js';
import { VouchersService } from './vouchers.service.js';

// Needs a real Postgres: TEST_DATABASE_URL=postgresql://postgres:pw@localhost:5432/postgres
const PG = process.env.TEST_DATABASE_URL;
const DB_NAME = 'radius_voucher_filters_test';
const RESELLER = '00000000-0000-4000-8000-000000000003';

describe('voucher date filters', () => {
  it('refuses days that are not dates or are the wrong way round', () => {
    for (const s of [listVouchersSchema, exportVouchersSchema, voucherSummarySchema]) {
      expect(s.safeParse({ from: '2026-12-24', to: '2026-12-24' }).success).toBe(true);
      expect(s.safeParse({ from: '2026-12-25', to: '2026-12-24' }).success).toBe(false);
      expect(s.safeParse({ from: '24/12/2026' }).success).toBe(false);
      expect(s.safeParse({ dateBy: 'expires' }).success).toBe(false);
    }
  });
});

describe.skipIf(!PG)('voucher counts and dates', () => {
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
    tenantId = (await db.tenant.create({ data: { slug: 'f', name: 'F' } })).id;
    const other = (await db.tenant.create({ data: { slug: 'o', name: 'O' } })).id;
    const plan = async (t: string, code: string) => (await db.plan.create({ data: { tenantId: t, code, name: code, price: '1000', dataMiB: 10, downKbps: 1, upKbps: 1, validitySeconds: 86_400, radiusGroup: `plan_${code}` } })).id;
    planId = await plan(tenantId, 'a');
    const made = new Date('2026-12-01T10:00:00Z');
    const card = { tenantId, planId, createdAt: made };
    await db.voucher.createMany({
      data: [
        { ...card, username: '1001' },
        { ...card, username: '1002', status: 'ACTIVE', soldAt: made, activatedAt: new Date('2026-12-23T21:59:59Z') }, // 23 Dec 23:59:59 in Khartoum
        { ...card, username: '1003', status: 'EXPIRED', soldAt: made, activatedAt: new Date('2026-12-23T22:00:00Z'), resellerId: RESELLER }, // 24 Dec 00:00
        { ...card, username: '1004', status: 'DISABLED', activatedAt: new Date('2026-12-24T21:59:59Z') }, // 24 Dec 23:59:59
        { ...card, username: '1005', status: 'EXPIRED', activatedAt: new Date('2026-12-24T10:00:00Z'), deletedAt: made },
        { ...card, username: '9001', tenantId: other, planId: await plan(other, 'b'), status: 'ACTIVE', activatedAt: new Date('2026-12-24T10:00:00Z') },
      ],
    });
    svc = new VouchersService(db as never, {} as never, {} as never, {} as never);
    const base = { locale: 'en', email: 'a@b.c', permissions: null, resellerId: null, id: '00000000-0000-4000-8000-000000000001', tenantId };
    admin = { ...base, role: 'ADMIN' };
    reseller = { ...base, role: 'RESELLER', resellerId: RESELLER };
  }, 180_000);
  afterAll(() => db?.$disconnect());

  const codes = async (q: object, user = admin) => (await svc.list(user, listVouchersSchema.parse(q))).items.map((v) => v.code).sort();
  const day = { dateBy: 'used', from: '2026-12-24', to: '2026-12-24' };

  it('counts used cards whatever their state now, without deleted or other providers\' cards', async () => {
    expect(await svc.summary(admin, voucherSummarySchema.parse({}))).toMatchObject({ total: 4, used: 3, notUsed: 1, sold: 2, byStatus: { UNUSED: 1, ACTIVE: 1, EXPIRED: 1, DISABLED: 1 } });
    expect(await svc.summary(reseller, voucherSummarySchema.parse({}))).toMatchObject({ total: 1, used: 1 });
    expect(await codes({ view: 'used' })).toEqual(['1002', '1003', '1004']);
  });

  it('takes whole Khartoum days, both ends included, in the list, the counts and the export', async () => {
    expect(await codes(day)).toEqual(['1003', '1004']);
    expect(await codes({ dateBy: 'used', to: '2026-12-23' })).toEqual(['1002']);
    expect(await svc.summary(admin, voucherSummarySchema.parse(day))).toMatchObject({ total: 2, used: 2, notUsed: 0 });
    let csv = '';
    for await (const part of svc.exportCsv(admin, exportVouchersSchema.parse(day))) csv += part;
    expect(csv.trim().split('\n')).toHaveLength(3);
  });

  it('earns what was paid for a sold card, the plan price for a used card with no sale, and nothing for a refunded one', async () => {
    const batch = async (quantity: number) => (await db.voucherBatch.create({ data: { tenantId, planId, quantity, layout: 'A4', status: 'READY', createdBy: admin.id } })).id;
    const sold = new Date('2026-11-10T10:00:00Z');
    const card = { tenantId, planId, createdAt: sold, soldAt: sold };
    const sale = { tenantId, type: 'VOUCHER_SALE', status: 'SUCCEEDED' } as const;
    const b1 = await batch(3);
    const b2 = await batch(1);
    await db.voucher.createMany({ data: [
      { ...card, username: '2001', batchId: b1 }, { ...card, username: '2002', batchId: b1, status: 'ACTIVE', activatedAt: sold }, { ...card, username: '2003', batchId: b1 }, // a reseller paid 2500 for three
      { ...card, username: '2004', batchId: b2, status: 'REFUNDED' },
      { ...card, username: '2005' }, // bought online, then replaced below
      { ...card, username: '2006', soldAt: null }, // stock on the shelf
      { ...card, username: '2007', soldAt: null, status: 'EXPIRED', activatedAt: sold }, // stock handed out by hand
    ] });
    const now = await db.voucher.findUniqueOrThrow({ where: { username: '2005' } });
    await db.voucher.create({ data: { ...card, username: '2000', deletedAt: sold, replacedById: now.id } });
    await db.transaction.createMany({ data: [
      { ...sale, batchId: b1, amount: '-2500', idempotencyKey: 's1', meta: { quantity: 3 } },
      { ...sale, batchId: b2, amount: '-1000', idempotencyKey: 's2', meta: { quantity: 1 } },
      { ...sale, type: 'ONLINE_SALE', amount: '900', idempotencyKey: 's3', meta: { voucherCode: '2000' } },
    ] });
    const nov = { from: '2026-11-10', to: '2026-11-10' };
    const s = await svc.summary(admin, voucherSummarySchema.parse(nov));
    expect(s).toMatchObject({ total: 7, used: 2, sold: 5 });
    expect(s.earned).toEqual({ total: '4400.00', recorded: { cards: 4, amount: '3400.00' }, unrecorded: { cards: 1, amount: '1000.00' } });
    expect((await svc.summary(admin, voucherSummarySchema.parse({ ...nov, q: '2007' }))).earned?.total).toBe('1000.00');
    expect((await svc.summary(reseller, voucherSummarySchema.parse(nov))).earned).toBeNull();
  });

  it('shows what each card used, open sessions included, and the data it has left', async () => {
    const MIB = 1_048_576n;
    await db.voucherUsage.create({ data: { username: '1002', closedOctets: -5n * MIB } }); // 5 MiB were added to the card
    const row = (id: string, input: bigint, output: bigint, stop: string | null) => db.$executeRaw`
      INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctstoptime, acctsessiontime, acctinputoctets, acctoutputoctets)
      VALUES (${id}, ${id}, '1002', '10.200.1.3'::inet, now() - interval '1 hour', ${stop}::timestamptz, 60, ${input}, ${output})`;
    await row('a', 1n * MIB, 2n * MIB, new Date().toISOString());
    await row('b', 0n, 4n * MIB, null);
    const { items } = await svc.list(admin, listVouchersSchema.parse({ from: '2026-12-01' }));
    expect(items.find((v) => v.code === '1002')!.traffic).toEqual({ sessions: 2, seconds: 120, inputOctets: Number(MIB), outputOctets: Number(6n * MIB), leftOctets: Number(8n * MIB) });
    expect(items.find((v) => v.code === '1001')!.traffic).toMatchObject({ sessions: 0, leftOctets: Number(10n * MIB) });
  });

  it('filters by the day a card was made or sold', async () => {
    expect(await codes({ from: '2026-12-01', to: '2026-12-01' })).toHaveLength(4);
    expect(await codes({ from: '2026-12-02' })).toEqual([]);
    expect(await codes({ dateBy: 'sold', from: '2026-12-01' })).toEqual(['1002', '1003']);
  });
});
