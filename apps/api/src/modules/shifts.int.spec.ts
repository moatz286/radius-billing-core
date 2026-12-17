import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('cashier shifts', () => {
  let t: TestApp;
  let tenantA: { id: string };
  let tenantB: { id: string };
  let adminA: { id: string; token: string };
  let adminB: { id: string; token: string };
  let root: { token: string };
  let plan: any; // price 1000
  let keyN = 0;
  const key = () => `shift-key-${++keyN}-${Date.now()}`;

  beforeAll(async () => {
    t = await startTestApp('radius_api_shifts_test');
    tenantA = await t.tenant('shift-a');
    tenantB = await t.tenant('shift-b');
    adminA = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantA.id });
    adminB = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantB.id });
    root = await t.user({ role: 'SUPER_ADMIN' });
    plan = await t.plan(adminA.token, { code: 'SHIFT', price: '1000' });
  }, 180_000);
  afterAll(() => t?.close());

  const cashier = (o: { discountPct?: string } = {}) => t.reseller({ tenantId: tenantA.id, balance: '100000', ...o });
  const sale = (token: string, body: Record<string, unknown> = {}, k = key()) =>
    t.call('POST', '/pos/sales', { token, headers: { 'idempotency-key': k }, body: { planId: plan.id, quantity: 1, ...body } });
  const open = (token: string, body: Record<string, unknown> = {}) => t.call('POST', '/pos/shifts/open', { token, body });
  const close = (token: string, id: string, body: Record<string, unknown>) => t.call('POST', `/pos/shifts/${id}/close`, { token, body });
  const cash = (received: string) => ({ tender: { method: 'CASH', received } });

  describe('opening', () => {
    it('opens with a float, and shows live empty totals', async () => {
      const c = await cashier();
      const res = await open(c.token, { openingFloat: '500', notes: 'Morning' });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        status: 'OPEN', closedAt: null, openingFloat: '500.00', notes: 'Morning', expectedCash: '500.00', countedCash: null, variance: null,
        totals: { salesCount: 0, vouchersSold: 0, retailTotal: '0.00', walletCost: '0.00', refundCount: 0, refunds: '0.00', cashTotal: '0.00', cashRefunds: '0.00' },
        cashier: { id: c.userId },
      });
      const current = await t.call('GET', '/pos/shifts/current', { token: c.token });
      expect(current.body.id).toBe(res.body.id);
    });
    it('defaults the float to zero and refuses a bad one', async () => {
      const c = await cashier();
      expect((await open(c.token, { openingFloat: '-5' })).status).toBe(400);
      expect((await open(c.token, { openingFloat: 'abc' })).status).toBe(400);
      expect((await open(c.token)).body.openingFloat).toBe('0.00');
    });
    it('allows one open shift per user, whatever races', async () => {
      const c = await cashier();
      const first = await open(c.token);
      const again = await open(c.token);
      expect(again.status).toBe(409);
      expect(again.body).toMatchObject({ code: 'SHIFT_ALREADY_OPEN', shiftId: first.body.id });
      const racer = await cashier();
      const both = await Promise.all([open(racer.token), open(racer.token)]);
      expect(both.map((r) => r.status).sort((a, b) => a - b)).toEqual([201, 409]);
      expect(await t.db.shift.count({ where: { userId: racer.userId, closedAt: null } })).toBe(1);
    });
    it('has no current shift before one is opened', async () => {
      const c = await cashier();
      const res = await t.call('GET', '/pos/shifts/current', { token: c.token });
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('NO_OPEN_SHIFT');
    });
    it('needs a tenant user, and a signed-in one', async () => {
      expect((await open(root.token)).status).toBe(400);
      expect((await t.call('POST', '/pos/shifts/open', { body: {} })).status).toBe(401);
    });
  });

  describe('sales during a shift', () => {
    it('links each sale and sums them: counts, retail, wallet cost, cash and expected cash', async () => {
      const c = await cashier({ discountPct: '10' });
      const shift = (await open(c.token, { openingFloat: '500' })).body;
      const a = await sale(c.token, { quantity: 2, ...cash('3000') }); // retail 2000, cost 1800, cash 2000 (3000 - 1000 change)
      const b = await sale(c.token, { quantity: 1 }); // retail 1000, cost 900, no cash tender
      expect(a.body.shiftId).toBe(shift.id);
      expect((await t.db.transaction.findUniqueOrThrow({ where: { id: b.body.transactionId } })).shiftId).toBe(shift.id);
      const now = (await t.call('GET', `/pos/shifts/${shift.id}`, { token: c.token })).body;
      expect(now.totals).toEqual({ salesCount: 2, subscriptionCount: 0, topUps: '0.00', vouchersSold: 3, retailTotal: '3000.00', walletCost: '2700.00', refundCount: 0, refunds: '0.00', cashTotal: '2000.00', cashRefunds: '0.00' });
      expect(now.expectedCash).toBe('2500.00'); // 500 float + 2000 cash
    });
    it('counts a retried sale once', async () => {
      const c = await cashier();
      const shift = (await open(c.token)).body;
      const k = key();
      await sale(c.token, { quantity: 2 }, k);
      await sale(c.token, { quantity: 2 }, k);
      expect((await t.call('GET', `/pos/shifts/${shift.id}`, { token: c.token })).body.totals).toMatchObject({ salesCount: 1, vouchersSold: 2 });
    });
    it('leaves a sale made with no shift open unlinked, and still works', async () => {
      const c = await cashier();
      const res = await sale(c.token);
      expect(res.status).toBe(201);
      expect(res.body.shiftId).toBeNull();
    });
    it("takes an admin's direct sales too: no wallet cost, but retail and cash", async () => {
      const shift = (await open(adminA.token, { openingFloat: '100' })).body;
      await sale(adminA.token, { quantity: 2, ...cash('2000') });
      const now = (await t.call('GET', `/pos/shifts/${shift.id}`, { token: adminA.token })).body;
      expect(now.totals).toMatchObject({ salesCount: 1, vouchersSold: 2, retailTotal: '2000.00', walletCost: '0.00', cashTotal: '2000.00' });
      expect(now.expectedCash).toBe('2100.00');
      await close(adminA.token, shift.id, { countedCash: '2100' });
    });
    it("counts only this user's sales", async () => {
      const a = await cashier();
      const b = await cashier();
      const sa = (await open(a.token)).body;
      const sb = (await open(b.token)).body;
      await sale(a.token, { quantity: 3 });
      expect((await t.call('GET', `/pos/shifts/${sb.id}`, { token: b.token })).body.totals.salesCount).toBe(0);
      expect((await t.call('GET', `/pos/shifts/${sa.id}`, { token: a.token })).body.totals.vouchersSold).toBe(3);
    });
  });

  describe('refunds', () => {
    it('counts against the shift that made the sale, and lowers the expected cash for a cash sale', async () => {
      const c = await cashier({ discountPct: '10' });
      const shift = (await open(c.token, { openingFloat: '200' })).body;
      const cashSale = (await sale(c.token, { quantity: 2, ...cash('2000') })).body;
      const plain = (await sale(c.token, { quantity: 1 })).body;
      await t.call('POST', `/sales/${cashSale.transactionId}/refund`, { token: adminA.token });
      await t.call('POST', `/sales/${plain.transactionId}/refund`, { token: adminA.token });
      const now = (await t.call('GET', `/pos/shifts/${shift.id}`, { token: c.token })).body;
      expect(now.totals).toMatchObject({ salesCount: 2, refundCount: 2, refunds: '3000.00', cashTotal: '2000.00', cashRefunds: '2000.00' });
      expect(now.expectedCash).toBe('200.00'); // float only: the cash sale was paid back, the other took no cash
    });
  });

  describe('closing', () => {
    it('freezes the expected cash and works out the variance', async () => {
      const c = await cashier();
      const shift = (await open(c.token, { openingFloat: '1000' })).body;
      await sale(c.token, { quantity: 2, ...cash('2000') });
      const closed = await close(c.token, shift.id, { countedCash: '2950', notes: 'Short 50' });
      expect(closed.status).toBe(201);
      expect(closed.body).toMatchObject({ status: 'CLOSED', expectedCash: '3000.00', countedCash: '2950.00', variance: '-50.00', notes: 'Short 50' });
      expect(closed.body.closedAt).not.toBeNull();
      expect((await t.call('GET', '/pos/shifts/current', { token: c.token })).status).toBe(404);
    });
    it('is final: closing twice is refused, and a refund later does not rewrite the count', async () => {
      const c = await cashier();
      const shift = (await open(c.token, { openingFloat: '0' })).body;
      const s = (await sale(c.token, { quantity: 1, ...cash('1000') })).body;
      await close(c.token, shift.id, { countedCash: '1000' });
      const twice = await close(c.token, shift.id, { countedCash: '5' });
      expect(twice.status).toBe(409);
      expect(twice.body.code).toBe('SHIFT_CLOSED');
      await t.call('POST', `/sales/${s.transactionId}/refund`, { token: adminA.token });
      const after = (await t.call('GET', `/pos/shifts/${shift.id}`, { token: c.token })).body;
      expect(after).toMatchObject({ expectedCash: '1000.00', countedCash: '1000.00', variance: '0.00' }); // the count stands
      expect(after.totals).toMatchObject({ refundCount: 1, refunds: '1000.00' }); // the totals show the refund
    });
    it('does not link later sales, and lets a new shift open', async () => {
      const c = await cashier();
      const shift = (await open(c.token)).body;
      await close(c.token, shift.id, { countedCash: '0' });
      expect((await sale(c.token)).body.shiftId).toBeNull();
      const next = await open(c.token, { openingFloat: '10' });
      expect(next.status).toBe(201);
      expect(next.body.id).not.toBe(shift.id);
    });
    it('needs a counted amount, and a shift of your own', async () => {
      const c = await cashier();
      const other = await cashier();
      const shift = (await open(c.token)).body;
      expect((await close(c.token, shift.id, {})).status).toBe(400);
      expect((await close(c.token, shift.id, { countedCash: '-1' })).status).toBe(400);
      expect((await close(other.token, shift.id, { countedCash: '0' })).status).toBe(404);
      expect((await close(c.token, '00000000-0000-4000-8000-000000000000', { countedCash: '0' })).status).toBe(404);
    });
    it("lets a tenant admin close a cashier's forgotten shift", async () => {
      const c = await cashier();
      const shift = (await open(c.token, { openingFloat: '100' })).body;
      const res = await close(adminA.token, shift.id, { countedCash: '100' });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ status: 'CLOSED', variance: '0.00' });
    });
  });

  describe('listing', () => {
    it("shows a cashier only their own, an admin the tenant's, and nobody another tenant's", async () => {
      const a = await cashier();
      const b = await cashier();
      const sa = (await open(a.token)).body;
      const sb = (await open(b.token)).body;
      const mine = (await t.call('GET', '/pos/shifts?limit=200', { token: a.token })).body.items.map((s: any) => s.id);
      expect(mine).toContain(sa.id);
      expect(mine).not.toContain(sb.id);
      expect((await t.call('GET', `/pos/shifts?userId=${b.userId}`, { token: a.token })).status).toBe(403);
      expect((await t.call('GET', `/pos/shifts/${sb.id}`, { token: a.token })).status).toBe(404);
      const all = (await t.call('GET', '/pos/shifts?limit=200', { token: adminA.token })).body.items.map((s: any) => s.id);
      expect(all).toEqual(expect.arrayContaining([sa.id, sb.id]));
      expect((await t.call('GET', `/pos/shifts?userId=${b.userId}`, { token: adminA.token })).body.items.map((s: any) => s.id)).toEqual([sb.id]);
      expect((await t.call('GET', '/pos/shifts', { token: adminB.token })).body.items).toEqual([]);
      expect((await t.call('GET', `/pos/shifts/${sa.id}`, { token: adminB.token })).status).toBe(404);
      expect((await t.call('GET', `/pos/shifts?tenantId=${tenantA.id}&limit=200`, { token: root.token })).body.items.length).toBeGreaterThan(0);
      expect((await t.call('GET', '/pos/shifts', { token: root.token })).status).toBe(400);
    });
    it('filters by status and by Khartoum day, and pages', async () => {
      const c = await cashier();
      const old = await t.db.shift.create({ data: { tenantId: tenantA.id, userId: c.userId, resellerId: c.id, openingFloat: '0', openedAt: new Date('2026-11-26T22:30:00Z'), closedAt: new Date('2026-11-27T10:00:00Z'), countedCash: '0', expectedCash: '0' } });
      const ids = async (q: string) => (await t.call('GET', `/pos/shifts?userId=${c.userId}${q}`, { token: adminA.token })).body.items.map((s: any) => s.id);
      // 22:30 UTC on the 26th is 00:30 on the 27th in Khartoum.
      expect(await ids('&from=2026-11-27&to=2026-11-27')).toEqual([old.id]);
      expect(await ids('&from=2026-11-26&to=2026-11-26')).toEqual([]);
      expect(await ids('&status=CLOSED')).toEqual([old.id]);
      expect(await ids('&status=OPEN')).toEqual([]);
      const live = (await open(c.token)).body;
      expect(await ids('&status=OPEN')).toEqual([live.id]);
      const page1 = (await t.call('GET', `/pos/shifts?userId=${c.userId}&limit=1`, { token: adminA.token })).body;
      expect(page1.items).toHaveLength(1);
      expect(page1.nextCursor).not.toBeNull();
      const page2 = (await t.call('GET', `/pos/shifts?userId=${c.userId}&limit=1&cursor=${page1.nextCursor}`, { token: adminA.token })).body;
      expect(page2.items[0].id).not.toBe(page1.items[0].id);
    });
  });
});
