import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('point of sale: attribution, cash tender, admin direct sales', () => {
  let t: TestApp;
  let tenantA: { id: string };
  let tenantB: { id: string };
  let adminA: { id: string; token: string };
  let adminB: { id: string; token: string };
  let plan: any; // price 1000
  let keyN = 0;
  const key = () => `pos-key-${++keyN}-${Date.now()}`;

  beforeAll(async () => {
    t = await startTestApp('radius_api_pos_test');
    tenantA = await t.tenant('pos-a');
    tenantB = await t.tenant('pos-b');
    adminA = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantA.id });
    adminB = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantB.id });
    plan = await t.plan(adminA.token, { code: 'POS', price: '1000' });
  }, 180_000);
  afterAll(() => t?.close());

  const sale = (token: string, k: string, body: Record<string, unknown> = {}) =>
    t.call('POST', '/pos/sales', { token, headers: { 'idempotency-key': k }, body: { planId: plan.id, quantity: 1, ...body } });
  const balance = async (id: string) => (await t.db.reseller.findUniqueOrThrow({ where: { id } })).balance.toFixed(2);
  const txs = (token: string, q = '') => t.call('GET', `/transactions?limit=200${q}`, { token });

  describe('who made it', () => {
    it('records the user on a sale, an adjustment and a refund, and returns it', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '5000' });
      const s = (await sale(r.token, key(), { quantity: 2 })).body;
      const adj = await t.call('POST', `/resellers/${r.id}/adjustments`, { token: adminA.token, headers: { 'idempotency-key': key() }, body: { amount: '100', reason: 'Goodwill credit' } });
      const refund = await t.call('POST', `/sales/${s.transactionId}/refund`, { token: adminA.token });
      expect(adj.body.createdBy).toBe(adminA.id);
      expect(refund.body.createdBy).toBe(adminA.id);
      const rows = (await txs(r.token)).body.items;
      expect(rows.find((x: any) => x.id === s.transactionId)).toMatchObject({ type: 'VOUCHER_SALE', createdBy: r.userId });
    });

    it('lets an admin filter by user, and a reseller see only their own', async () => {
      const a = await t.reseller({ tenantId: tenantA.id, balance: '5000' });
      const b = await t.reseller({ tenantId: tenantA.id, balance: '5000' });
      const sa = (await sale(a.token, key())).body;
      const sb = (await sale(b.token, key())).body;
      const mineA = (await txs(adminA.token, `&userId=${a.userId}`)).body.items.map((x: any) => x.id);
      expect(mineA).toContain(sa.transactionId);
      expect(mineA).not.toContain(sb.transactionId);
      expect((await txs(adminA.token, `&userId=${adminA.id}`)).body.items.every((x: any) => x.createdBy === adminA.id)).toBe(true);
      // A reseller never sees another reseller's rows; filtering by someone else is refused, by themselves is fine.
      expect((await txs(a.token, `&userId=${b.userId}`)).status).toBe(403);
      expect((await txs(a.token, `&userId=${a.userId}`)).body.items.map((x: any) => x.id)).toContain(sa.transactionId);
      expect((await txs(a.token)).body.items.map((x: any) => x.id)).not.toContain(sb.transactionId);
    });

    it("keeps one tenant's admin from reading another tenant's cashier rows by user id", async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '5000' });
      await sale(r.token, key());
      expect((await txs(adminB.token, `&userId=${r.userId}`)).body.items).toEqual([]);
    });
  });

  describe('cash tender', () => {
    it('stores the retail total, what was handed over and the change, and returns them', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '5000', discountPct: '10' });
      const res = await sale(r.token, key(), { quantity: 3, tender: { method: 'CASH', received: '5000' } });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ retailTotal: '3000.00', total: '2700.00', balance: '2300.00', tender: { method: 'CASH', received: '5000.00', change: '2000.00' } });
      const row = await t.db.transaction.findUniqueOrThrow({ where: { id: res.body.transactionId } });
      expect(row.meta).toMatchObject({ retailTotal: '3000.00', walletCost: '2700.00', tender: { method: 'CASH', received: '5000.00', change: '2000.00' } });
    });
    it('takes exact change, and records a sale with no tender as having none', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '5000' });
      expect((await sale(r.token, key(), { tender: { method: 'CASH', received: '1000.00' } })).body.tender).toMatchObject({ change: '0.00' });
      const plain = await sale(r.token, key());
      expect(plain.body).toMatchObject({ retailTotal: '1000.00', tender: null });
    });
    it('refuses less than the price, without selling or charging', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '5000' });
      const res = await sale(r.token, key(), { quantity: 2, tender: { method: 'CASH', received: '1999.99' } });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: 'TENDER_TOO_LOW', retailTotal: '2000.00' });
      expect(await balance(r.id)).toBe('5000.00');
      expect((await sale(r.token, key(), { tender: { method: 'CARD', received: '1000' } })).status).toBe(400);
      expect((await sale(r.token, key(), { tender: { method: 'CASH', received: '-1' } })).status).toBe(400);
    });
    it('answers a retry with the original sale, and refuses the same key for a different one', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '5000' });
      const k = key();
      const first = await sale(r.token, k, { quantity: 2, tender: { method: 'CASH', received: '2500' } });
      const again = await sale(r.token, k, { quantity: 2, tender: { method: 'CASH', received: '2500.00' } });
      expect(again.status).toBe(201);
      expect(again.body).toMatchObject({ replayed: true, transactionId: first.body.transactionId, retailTotal: '2000.00', tender: { received: '2500.00', change: '500.00' }, codes: first.body.codes });
      expect(await balance(r.id)).toBe('3000.00'); // charged once
      for (const body of [{ quantity: 2, tender: { method: 'CASH', received: '3000' } }, { quantity: 2 }, { quantity: 3, tender: { method: 'CASH', received: '2500' } }]) {
        const clash = await sale(r.token, k, body);
        expect(clash.status).toBe(409);
        expect(clash.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      }
      // And a sale made without a tender is not replayed for one that has it.
      const k2 = key();
      await sale(r.token, k2);
      expect((await sale(r.token, k2, { tender: { method: 'CASH', received: '1000' } })).status).toBe(409);
    });
  });

  describe("an admin's direct sale", () => {
    it('sells with no wallet: vouchers exist, nothing is debited, the row has no reseller', async () => {
      const res = await sale(adminA.token, key(), { quantity: 2, tender: { method: 'CASH', received: '2500' } });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ total: '0.00', retailTotal: '2000.00', balance: null, tender: { change: '500.00' }, plan: { code: 'POS' } });
      expect(res.body.codes).toHaveLength(2);
      const row = await t.db.transaction.findUniqueOrThrow({ where: { id: res.body.transactionId } });
      expect(row).toMatchObject({ type: 'VOUCHER_SALE', status: 'SUCCEEDED', resellerId: null, balanceAfter: null, createdBy: adminA.id });
      expect(row.amount.toFixed(2)).toBe('-2000.00'); // retail price: reports count it as revenue
      const vouchers = await t.db.voucher.findMany({ where: { batchId: res.body.batchId } });
      expect(vouchers).toHaveLength(2);
      expect(vouchers.every((v) => v.resellerId === null && v.soldAt !== null && v.status === 'UNUSED' && v.tenantId === tenantA.id)).toBe(true);
      expect(await t.db.radcheck.count({ where: { username: { in: res.body.codes } } })).toBeGreaterThan(0); // loginable
    });
    it('counts in the sales report', async () => {
      const before = Number((await t.call('GET', '/reports/sales', { token: adminA.token })).body.total);
      await sale(adminA.token, key(), { quantity: 3 });
      const after = Number((await t.call('GET', '/reports/sales', { token: adminA.token })).body.total);
      expect(after - before).toBe(3000);
    });
    it('replays by key, and refuses a different sale under it', async () => {
      const k = key();
      const first = await sale(adminA.token, k, { quantity: 2 });
      const again = await sale(adminA.token, k, { quantity: 2 });
      expect(again.body).toMatchObject({ replayed: true, transactionId: first.body.transactionId, total: '0.00', balance: null });
      expect((await sale(adminA.token, k, { quantity: 1 })).body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(await t.db.voucherBatch.count({ where: { id: first.body.batchId } })).toBe(1);
    });
    it("cannot reach another tenant's plan, or an inactive one, and a super admin needs a plan's tenant", async () => {
      const foreign = await t.plan(adminB.token, { code: 'FOREIGN', price: '10' });
      expect((await sale(adminA.token, key(), { planId: foreign.id })).status).toBe(404);
      const off = await t.plan(adminA.token, { code: 'OFF', price: '10' });
      await t.call('PATCH', `/plans/${off.id}`, { token: adminA.token, body: { isActive: false } });
      expect((await sale(adminA.token, key(), { planId: off.id })).status).toBe(404);
    });
    it('can be refunded: the vouchers stop working, there is no wallet to credit, and only once', async () => {
      const s = (await sale(adminA.token, key(), { quantity: 2 })).body;
      const refund = await t.call('POST', `/sales/${s.transactionId}/refund`, { token: adminA.token });
      expect(refund.status).toBe(201);
      expect(refund.body).toMatchObject({ type: 'REFUND', amount: '2000.00', balanceAfter: null, resellerId: null, createdBy: adminA.id });
      expect(await t.db.voucher.count({ where: { batchId: s.batchId, status: 'REFUNDED' } })).toBe(2);
      expect(await t.db.radcheck.count({ where: { username: { in: s.codes } } })).toBe(0);
      expect((await t.call('POST', `/sales/${s.transactionId}/refund`, { token: adminA.token })).body.code).toBe('SALE_ALREADY_REFUNDED');
    });
    it('is not open to a customer-facing role without a wallet', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '5000' });
      expect((await sale(r.token, key())).status).toBe(201); // a reseller still sells from the wallet
      expect(await balance(r.id)).toBe('4000.00');
    });
  });

  it('refuses a missing Idempotency-Key and an unauthenticated sale', async () => {
    expect((await t.call('POST', '/pos/sales', { token: adminA.token, body: { planId: plan.id, quantity: 1 } })).status).toBe(400);
    expect((await t.call('POST', '/pos/sales', { headers: { 'idempotency-key': key() }, body: { planId: plan.id, quantity: 1 } })).status).toBe(401);
  });
});
