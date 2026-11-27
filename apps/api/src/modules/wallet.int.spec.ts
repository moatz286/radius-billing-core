import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('resellers, wallet and sales', () => {
  let t: TestApp;
  let tenantA: { id: string };
  let tenantB: { id: string };
  let adminA: { token: string };
  let adminB: { token: string };
  let plan: any; // price 1000
  let keyN = 0;
  const key = () => `test-key-${++keyN}-${Date.now()}`;

  beforeAll(async () => {
    t = await startTestApp('radius_api_wallet_test');
    tenantA = await t.tenant('alpha');
    tenantB = await t.tenant('beta');
    adminA = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantA.id });
    adminB = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantB.id });
    plan = await t.plan(adminA.token, { code: 'SELL', price: '1000' });
  }, 180_000);
  afterAll(() => t?.close());

  const sale = (token: string, k: string, body: Record<string, unknown> = {}) =>
    t.call('POST', '/pos/sales', { token, headers: { 'idempotency-key': k }, body: { planId: plan.id, quantity: 1, ...body } });
  const balance = async (id: string) => (await t.db.reseller.findUniqueOrThrow({ where: { id } })).balance.toFixed(2);

  describe('resellers', () => {
    it('an admin creates a reseller with a login that can sign in', async () => {
      const res = await t.call('POST', '/resellers', {
        token: adminA.token,
        body: { name: 'Kiosk One', creditLimit: '5000', discountPct: '10', user: { email: 'kiosk1@example.test', password: 'a-long-enough-password' } },
      });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ name: 'Kiosk One', balance: '0.00', creditLimit: '5000.00', available: '5000.00', discountPct: '10.00', isActive: true });
      const login = await t.call('POST', '/auth/login', { body: { email: 'kiosk1@example.test', password: 'a-long-enough-password' } });
      expect(login.status).toBe(200);
      expect(login.body.user).toMatchObject({ role: 'RESELLER', resellerId: res.body.id, tenantId: tenantA.id });
      const row = await t.db.reseller.findUniqueOrThrow({ where: { id: res.body.id } });
      expect(row.path).toBe(`/${res.body.id}/`);
    });

    it('builds a materialized path for a sub-reseller and limits each reseller to their subtree', async () => {
      const parent = (await t.call('POST', '/resellers', { token: adminA.token, body: { name: 'Parent', user: { email: 'parent@example.test', password: 'a-long-enough-password' } } })).body;
      const child = (await t.call('POST', '/resellers', { token: adminA.token, body: { name: 'Child', parentId: parent.id, user: { email: 'child@example.test', password: 'a-long-enough-password' } } })).body;
      expect((await t.db.reseller.findUniqueOrThrow({ where: { id: child.id } })).path).toBe(`/${parent.id}/${child.id}/`);
      const parentToken = (await t.call('POST', '/auth/login', { body: { email: 'parent@example.test', password: 'a-long-enough-password' } })).body.accessToken;
      const childToken = (await t.call('POST', '/auth/login', { body: { email: 'child@example.test', password: 'a-long-enough-password' } })).body.accessToken;
      expect((await t.call('GET', '/resellers', { token: parentToken })).body.map((r: any) => r.name)).toEqual(['Parent', 'Child']);
      expect((await t.call('GET', '/resellers', { token: childToken })).body.map((r: any) => r.name)).toEqual(['Child']);
      expect((await t.call('GET', `/resellers/${parent.id}`, { token: childToken })).status).toBe(404); // not their subtree
      expect((await t.call('GET', `/resellers/${child.id}`, { token: parentToken })).status).toBe(200);
    });

    it('refuses a duplicate email, a foreign parent, and a weak password', async () => {
      const body = { name: 'Dup', user: { email: 'kiosk1@example.test', password: 'a-long-enough-password' } };
      expect((await t.call('POST', '/resellers', { token: adminA.token, body })).status).toBe(409);
      const other = (await t.call('POST', '/resellers', { token: adminB.token, body: { name: 'Other', user: { email: 'other@example.test', password: 'a-long-enough-password' } } })).body;
      expect((await t.call('POST', '/resellers', { token: adminA.token, body: { ...body, user: { ...body.user, email: 'new@example.test' }, parentId: other.id } })).status).toBe(404);
      expect((await t.call('POST', '/resellers', { token: adminA.token, body: { ...body, user: { email: 'weak@example.test', password: 'short' } } })).status).toBe(400);
    });

    it('does not show one tenant’s resellers to another', async () => {
      const names = (await t.call('GET', '/resellers', { token: adminB.token })).body.map((r: any) => r.name);
      expect(names).toEqual(['Other']);
    });

    it('deactivating a reseller cuts off its staff immediately', async () => {
      const r = await t.reseller({ tenantId: tenantA.id });
      expect((await t.call('GET', '/wallet', { token: r.token })).status).toBe(200);
      expect((await t.call('PATCH', `/resellers/${r.id}`, { token: adminA.token, body: { isActive: false } })).status).toBe(200);
      expect((await t.call('GET', '/wallet', { token: r.token })).status).toBe(401);
    });

    it('only admins may create or change resellers', async () => {
      const r = await t.reseller({ tenantId: tenantA.id });
      expect((await t.call('POST', '/resellers', { token: r.token, body: { name: 'x', user: { email: 'x@example.test', password: 'a-long-enough-password' } } })).status).toBe(403);
      expect((await t.call('PATCH', `/resellers/${r.id}`, { token: r.token, body: { creditLimit: '999999' } })).status).toBe(403);
    });
  });

  describe('selling vouchers', () => {
    it('debits the wallet at the reseller’s discount and returns loginable codes', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '10000', discountPct: '10' });
      const res = await sale(r.token, key(), { quantity: 3 });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ total: '2700.00', balance: '7300.00', layout: 'T80', plan: { code: 'SELL', price: '1000.00' } });
      expect(res.body.codes).toHaveLength(3);
      expect(await balance(r.id)).toBe('7300.00');

      const vouchers = await t.db.voucher.findMany({ where: { batchId: res.body.batchId } });
      expect(vouchers).toHaveLength(3);
      expect(vouchers.every((v) => v.resellerId === r.id && v.soldAt !== null && v.status === 'UNUSED')).toBe(true);
      expect(await t.db.radcheck.count({ where: { username: { in: res.body.codes } } })).toBe(3);

      const tx = await t.db.transaction.findUniqueOrThrow({ where: { id: res.body.transactionId } });
      expect(tx).toMatchObject({ type: 'VOUCHER_SALE', status: 'SUCCEEDED', resellerId: r.id });
      expect(tx.amount.toFixed(2)).toBe('-2700.00');
      expect(tx.balanceAfter?.toFixed(2)).toBe('7300.00');
      expect(await t.db.auditLog.count({ where: { action: 'sale.create', entityId: tx.id } })).toBe(1);
    });

    it('rounds the discounted total half up to two decimals', async () => {
      const odd = await t.plan(adminA.token, { code: 'ODD', price: '33.33' });
      const r = await t.reseller({ tenantId: tenantA.id, balance: '1000', discountPct: '12.5' });
      const res = await sale(r.token, key(), { planId: odd.id, quantity: 3 });
      expect(res.body.total).toBe('87.49'); // 33.33 × 3 × 0.875 = 87.48875
    });

    it('may spend into the credit line, but never past it', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '500', creditLimit: '1000' }); // 1500 available
      const first = await sale(r.token, key(), { quantity: 1 });
      expect(first.body.balance).toBe('-500.00');
      const tooMuch = await sale(r.token, key(), { quantity: 2 }); // would need 2000, only 500 left
      expect(tooMuch.status).toBe(402);
      expect(tooMuch.body).toMatchObject({ message: 'Insufficient balance', code: 'WALLET_INSUFFICIENT', available: '500.00' });
      expect(await balance(r.id)).toBe('-500.00'); // untouched
      expect(await t.db.voucher.count({ where: { resellerId: r.id } })).toBe(1); // no vouchers left behind
      expect(await t.db.voucherBatch.count({ where: { resellerId: r.id } })).toBe(1);
    });

    it('charges once when the same request is retried', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '5000' });
      const k = key();
      const a = await sale(r.token, k, { quantity: 2 });
      const b = await sale(r.token, k, { quantity: 2 });
      expect(b.status).toBe(201);
      expect(b.body).toMatchObject({ transactionId: a.body.transactionId, replayed: true, total: '2000.00', balance: '3000.00' });
      expect([...b.body.codes].sort((x: string, y: string) => x.localeCompare(y))).toEqual([...a.body.codes].sort((x: string, y: string) => x.localeCompare(y)));
      expect(await balance(r.id)).toBe('3000.00');
    });

    it('charges once when duplicates arrive at the same moment', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '5000' });
      const k = key();
      const results = await Promise.all([1, 2, 3, 4, 5].map(() => sale(r.token, k, { quantity: 1 })));
      expect(results.every((x) => x.status === 201)).toBe(true);
      expect(new Set(results.map((x) => x.body.transactionId)).size).toBe(1);
      expect(await balance(r.id)).toBe('4000.00');
      expect(await t.db.voucher.count({ where: { resellerId: r.id } })).toBe(1);
    });

    it('refuses to reuse a key for a different sale', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '5000' });
      const k = key();
      await sale(r.token, k, { quantity: 1 });
      const changed = await sale(r.token, k, { quantity: 2 });
      expect(changed.status).toBe(409);
      expect(changed.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    it('never lets concurrent sales overdraw the wallet', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '2500' });
      const results = await Promise.all([1, 2, 3, 4, 5].map(() => sale(r.token, key(), { quantity: 1 })));
      expect(results.filter((x) => x.status === 201)).toHaveLength(2); // 2 × 1000 fits, a 3rd needs 3000
      expect(results.filter((x) => x.status === 402)).toHaveLength(3);
      expect(await balance(r.id)).toBe('500.00');
      expect(await t.db.voucher.count({ where: { resellerId: r.id } })).toBe(2);
    });

    it('needs an Idempotency-Key and a valid quantity', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '5000' });
      const noKey = await t.call('POST', '/pos/sales', { token: r.token, body: { planId: plan.id, quantity: 1 } });
      expect(noKey.status).toBe(400);
      expect(JSON.stringify(noKey.body)).toContain('Idempotency-Key');
      expect((await sale(r.token, key(), { quantity: 0 })).status).toBe(400);
      expect((await sale(r.token, key(), { quantity: 201 })).status).toBe(400);
      expect(await balance(r.id)).toBe('5000.00');
    });

    it('refuses another tenant’s plan and an inactive plan, without charging', async () => {
      const r = await t.reseller({ tenantId: tenantB.id, balance: '5000' });
      expect((await sale(r.token, key())).status).toBe(404); // plan belongs to tenant A
      const off = await t.plan(adminA.token, { code: 'OFFSALE' });
      await t.call('PATCH', `/plans/${off.id}`, { token: adminA.token, body: { isActive: false } });
      const ra = await t.reseller({ tenantId: tenantA.id, balance: '5000' });
      expect((await sale(ra.token, key(), { planId: off.id })).status).toBe(404);
      expect(await balance(r.id)).toBe('5000.00');
      expect(await balance(ra.id)).toBe('5000.00');
    });

    it('is for resellers (from the wallet) and admins (direct, see pos.int.spec.ts), and no one else', async () => {
      expect((await sale(adminA.token, key())).status).toBe(201);
      expect((await t.call('POST', '/pos/sales', { headers: { 'idempotency-key': key() }, body: { planId: plan.id, quantity: 1 } })).status).toBe(401);
    });
  });

  describe('adjustments', () => {
    it('credits and debits with a reason, and refuses to go past the credit line', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '100', creditLimit: '50' });
      const up = await t.call('POST', `/resellers/${r.id}/adjustments`, { token: adminA.token, headers: { 'idempotency-key': key() }, body: { amount: '400.50', reason: 'Cash deposit' } });
      expect(up.status).toBe(201);
      expect(up.body).toMatchObject({ type: 'ADJUSTMENT', amount: '400.50', balanceAfter: '500.50' });
      const down = await t.call('POST', `/resellers/${r.id}/adjustments`, { token: adminA.token, headers: { 'idempotency-key': key() }, body: { amount: -300, reason: 'Correction' } });
      expect(down.body.balanceAfter).toBe('200.50');
      const tooFar = await t.call('POST', `/resellers/${r.id}/adjustments`, { token: adminA.token, headers: { 'idempotency-key': key() }, body: { amount: '-300', reason: 'Too much' } });
      expect(tooFar.status).toBe(402);
      expect(await balance(r.id)).toBe('200.50');
    });

    it('applies a retried adjustment once', async () => {
      const r = await t.reseller({ tenantId: tenantA.id });
      const k = key();
      const body = { amount: '250', reason: 'Top-up at the counter' };
      const a = await t.call('POST', `/resellers/${r.id}/adjustments`, { token: adminA.token, headers: { 'idempotency-key': k }, body });
      const b = await t.call('POST', `/resellers/${r.id}/adjustments`, { token: adminA.token, headers: { 'idempotency-key': k }, body });
      expect(b.body.id).toBe(a.body.id);
      expect(await balance(r.id)).toBe('250.00');
    });

    it('is admin-only and tenant-scoped, and rejects zero and missing reasons', async () => {
      const r = await t.reseller({ tenantId: tenantA.id });
      const call = (token: string, body: unknown) => t.call('POST', `/resellers/${r.id}/adjustments`, { token, headers: { 'idempotency-key': key() }, body });
      expect((await call(r.token, { amount: '100', reason: 'self-credit' })).status).toBe(403);
      expect((await call(adminB.token, { amount: '100', reason: 'other tenant' })).status).toBe(404);
      expect((await call(adminA.token, { amount: '0', reason: 'nothing' })).status).toBe(400);
      expect((await call(adminA.token, { amount: '5' })).status).toBe(400);
      expect(await balance(r.id)).toBe('0.00');
    });
  });

  describe('refunds', () => {
    it('returns the money and kills unused vouchers, once', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '5000' });
      const s = (await sale(r.token, key(), { quantity: 2 })).body;
      const refund = await t.call('POST', `/sales/${s.transactionId}/refund`, { token: adminA.token });
      expect(refund.status).toBe(201);
      expect(refund.body).toMatchObject({ type: 'REFUND', amount: '2000.00', balanceAfter: '5000.00' });
      expect(await balance(r.id)).toBe('5000.00');
      expect(await t.db.voucher.count({ where: { batchId: s.batchId, status: 'REFUNDED' } })).toBe(2);
      expect(await t.db.radcheck.count({ where: { username: { in: s.codes } } })).toBe(0);
      const twice = await t.call('POST', `/sales/${s.transactionId}/refund`, { token: adminA.token });
      expect(twice.status).toBe(409);
      expect(twice.body.code).toBe('SALE_ALREADY_REFUNDED');
      expect(await balance(r.id)).toBe('5000.00');
    });

    it('refuses once any voucher has been used', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '5000' });
      const s = (await sale(r.token, key(), { quantity: 2 })).body;
      await t.db.voucher.update({ where: { username: s.codes[0] }, data: { status: 'ACTIVE' } });
      const used = await t.call('POST', `/sales/${s.transactionId}/refund`, { token: adminA.token });
      expect(used.status).toBe(409);
      expect(used.body.code).toBe('REFUND_VOUCHERS_IN_USE');
      expect(await balance(r.id)).toBe('3000.00');
    });

    it('is admin-only and tenant-scoped', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '5000' });
      const s = (await sale(r.token, key())).body;
      expect((await t.call('POST', `/sales/${s.transactionId}/refund`, { token: r.token })).status).toBe(403);
      expect((await t.call('POST', `/sales/${s.transactionId}/refund`, { token: adminB.token })).status).toBe(404);
    });
  });

  describe('wallet and ledger views', () => {
    it('a reseller sees their wallet and only their own ledger', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '3000' });
      const other = await t.reseller({ tenantId: tenantA.id, balance: '3000' });
      await sale(r.token, key());
      await sale(other.token, key());
      const w = await t.call('GET', '/wallet', { token: r.token });
      expect(w.body).toMatchObject({ balance: '2000.00', available: '2000.00' });
      expect(w.body.recent).toHaveLength(1);
      const ledger = await t.call('GET', '/transactions', { token: r.token });
      expect(ledger.body.items).toHaveLength(1);
      expect(ledger.body.items[0]).toMatchObject({ type: 'VOUCHER_SALE', amount: '-1000.00', resellerId: r.id });
      // A reseller cannot widen the view by naming another reseller.
      expect((await t.call('GET', `/transactions?resellerId=${other.id}`, { token: r.token })).body.items.every((x: any) => x.resellerId === r.id)).toBe(true);
    });

    it('an admin sees the tenant’s ledger, filterable, with paging', async () => {
      const all = await t.call('GET', '/transactions?limit=3', { token: adminA.token });
      expect(all.body.items).toHaveLength(3);
      expect(all.body.nextCursor).toBeTruthy();
      const next = await t.call('GET', `/transactions?limit=3&cursor=${all.body.nextCursor}`, { token: adminA.token });
      expect(next.body.items[0].id).not.toBe(all.body.items[0].id);
      const refunds = await t.call('GET', '/transactions?type=REFUND&limit=200', { token: adminA.token });
      expect(refunds.body.items.every((x: any) => x.type === 'REFUND')).toBe(true);
      expect((await t.call('GET', '/transactions?limit=200', { token: adminB.token })).body.items).toHaveLength(0);
    });

    it('a non-reseller has no wallet', async () => {
      expect((await t.call('GET', '/wallet', { token: adminA.token })).status).toBe(400);
    });

    it('the ledger rows cannot be edited or deleted', async () => {
      const row = await t.db.transaction.findFirstOrThrow({ where: { status: 'SUCCEEDED' } });
      await expect(t.db.transaction.update({ where: { id: row.id }, data: { amount: '1' } })).rejects.toThrow();
      await expect(t.db.transaction.delete({ where: { id: row.id } })).rejects.toThrow();
    });
  });

});
