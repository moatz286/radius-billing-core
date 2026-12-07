import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('refunds of renewals and add-ons, and usage changes that retry safely', () => {
  let t: TestApp;
  let tenant: { id: string };
  let admin: { id: string; token: string };
  let plan: any; // 1000, 1000 MiB, 30 days
  let plan2: any; // 2000, 30 days
  let n = 0;
  const key = () => `refund-key-${++n}-${Date.now()}`;
  const MIB = 1048576;

  beforeAll(async () => {
    t = await startTestApp('radius_api_subrefund_test');
    tenant = await t.tenant('subrefund');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    plan = await t.plan(admin.token, { code: 'RF1', price: '1000', validitySeconds: 30 * 86_400, dataMiB: 1000 });
    plan2 = await t.plan(admin.token, { code: 'RF2', price: '2000', validitySeconds: 30 * 86_400, dataMiB: 5000 });
  }, 180_000);
  afterAll(() => t?.close());

  const create = (token: string, o: Record<string, unknown> = {}) =>
    t.call('POST', '/subscribers', { token, headers: { 'idempotency-key': key() }, body: { username: `rf${++n}${Date.now() % 100000}`, fullName: 'R', planId: plan.id, ...o } });
  const sub = async (token = admin.token, o: Record<string, unknown> = {}) => (await create(token, o)).body.subscriber;
  const renew = (token: string, id: string, body: Record<string, unknown> = {}) => t.call('POST', `/subscribers/${id}/renew`, { token, headers: { 'idempotency-key': key() }, body });
  const refund = (token: string, id: string, txId: string) => t.call('POST', `/subscribers/${id}/charges/${txId}/refund`, { token });
  const get = async (id: string) => (await t.call('GET', `/subscribers/${id}`, { token: admin.token })).body;
  const walletOf = async (id: string) => (await t.db.reseller.findUniqueOrThrow({ where: { id } })).balance.toFixed(2);

  describe('refunds', () => {
    it('takes back the latest renewal: the end date, the wallet and the shift, once', async () => {
      const r = await t.reseller({ tenantId: tenant.id, balance: '10000', discountPct: '10' });
      const shift = (await t.call('POST', '/pos/shifts/open', { token: r.token, body: { openingFloat: '0' } })).body;
      const s = await sub(r.token); // activation: 900 from the wallet
      const first = await get(s.id);
      const paid = await renew(r.token, s.id, { tender: { method: 'CASH', received: '1000' } });
      expect(paid.status).toBe(201);
      expect(await walletOf(r.id)).toBe('8200.00');
      const denied = await refund(r.token, s.id, paid.body.transactionId);
      expect(denied.status).toBe(403); // a seller cannot refund
      const res = await refund(admin.token, s.id, paid.body.transactionId);
      expect(res.status).toBe(201);
      expect(res.body.refund).toMatchObject({ refundOf: paid.body.transactionId, retailRefunded: '1000.00', walletRefunded: '900.00', balanceRefunded: null });
      expect(res.body.subscriber.expiresAt).toBe(first.expiresAt); // the end date it had before
      expect(await walletOf(r.id)).toBe('9100.00'); // only the activation is still paid
      const row = await t.db.transaction.findFirstOrThrow({ where: { id: res.body.refund.transactionId } });
      expect(row).toMatchObject({ type: 'REFUND', shiftId: paid.body.shiftId, resellerId: r.id });
      const live = (await t.call('GET', `/pos/shifts/${shift.id}`, { token: r.token })).body;
      expect(live.totals).toMatchObject({ refundCount: 1, refunds: '1000.00' });
      const again = await refund(admin.token, s.id, paid.body.transactionId);
      expect(again.status).toBe(409);
      expect(again.body.code).toBe('CHARGE_ALREADY_REFUNDED');
      expect(await walletOf(r.id)).toBe('9100.00'); // nothing was returned twice
    });

    it('refuses a renewal that is not the latest, and the one after it works', async () => {
      const s = await sub();
      const one = await renew(admin.token, s.id);
      const two = await renew(admin.token, s.id);
      const late = await refund(admin.token, s.id, one.body.transactionId);
      expect(late.status).toBe(409);
      expect(late.body.code).toBe('REFUND_NOT_LATEST');
      expect((await refund(admin.token, s.id, two.body.transactionId)).status).toBe(201);
      expect((await refund(admin.token, s.id, one.body.transactionId)).status).toBe(201); // now it is the latest
    });

    it('returns a balance payment to the balance, in the customer\'s own ledger', async () => {
      const s = await sub();
      await t.call('POST', `/subscribers/${s.id}/balance`, { token: admin.token, headers: { 'idempotency-key': key() }, body: { amount: '1500' } });
      const paid = await renew(admin.token, s.id, { payWith: 'BALANCE' });
      expect((await get(s.id)).balance).toBe('500.00');
      const res = await refund(admin.token, s.id, paid.body.transactionId);
      expect(res.body.refund).toMatchObject({ balanceRefunded: '1000.00', balance: '1500.00', walletRefunded: null });
      expect((await get(s.id)).balance).toBe('1500.00');
      const ledger = (await t.call('GET', `/subscribers/${s.id}/ledger`, { token: admin.token })).body;
      expect(ledger.items[0]).toMatchObject({ kind: 'REFUND', amount: '1000.00', balanceAfter: '1500.00', transactionId: paid.body.transactionId });
    });

    it('puts back the plan and the usage that the renewal reset', async () => {
      const s = await sub();
      await t.call('POST', `/subscribers/${s.id}/usage`, { token: admin.token, headers: { 'idempotency-key': key() }, body: { usedMiB: 300 } });
      const paid = await renew(admin.token, s.id, { planId: plan2.id });
      expect((await get(s.id)).planId).toBe(plan2.id);
      expect((await get(s.id)).quota.data.usedBytes).toBe(0); // a new period
      const res = await refund(admin.token, s.id, paid.body.transactionId);
      expect(res.body.subscriber.planId).toBe(plan.id);
      expect((await get(s.id)).quota.data.usedBytes).toBe(300 * MIB);
      const group = await t.db.radusergroup.findMany({ where: { username: s.username } });
      expect(group.map((g) => g.groupname)).toEqual([(await t.db.plan.findUniqueOrThrow({ where: { id: plan.id } })).radiusGroup]);
    });

    it('takes back an activation: the account is closed again until it is paid', async () => {
      const made = await create(admin.token);
      const s = made.body.subscriber;
      expect((await get(s.id)).status).toBe('ACTIVE');
      const res = await refund(admin.token, s.id, made.body.activation.transactionId);
      expect(res.status).toBe(201);
      expect(res.body.subscriber).toMatchObject({ status: 'PENDING', expiresAt: null });
      const checks = await t.db.radcheck.findMany({ where: { username: s.username } });
      expect(checks.find((c) => c.attribute === 'Auth-Type')?.value).toBe('Reject');
      expect(checks.find((c) => c.attribute === 'Expiration')).toBeUndefined();
    });

    it('takes an add-on away again, but not once a renewal has replaced the period', async () => {
      const s = await sub();
      const addOn = (await t.call('POST', '/addons', { token: admin.token, body: { code: `RFA${++n}`, name: 'Extra', price: '200', extraMiB: 500 } })).body;
      await t.call('POST', `/subscribers/${s.id}/usage`, { token: admin.token, headers: { 'idempotency-key': key() }, body: { usedMiB: 900 } });
      const bought = await t.call('POST', `/subscribers/${s.id}/addons`, { token: admin.token, headers: { 'idempotency-key': key() }, body: { addOnId: addOn.id } });
      expect((await get(s.id)).quota.data.usedBytes).toBe(400 * MIB);
      expect((await refund(admin.token, s.id, bought.body.transactionId)).status).toBe(201);
      expect((await get(s.id)).quota.data.usedBytes).toBe(900 * MIB);
      const again = await t.call('POST', `/subscribers/${s.id}/addons`, { token: admin.token, headers: { 'idempotency-key': key() }, body: { addOnId: addOn.id } });
      await renew(admin.token, s.id);
      const late = await refund(admin.token, s.id, again.body.transactionId);
      expect(late.status).toBe(409);
      expect(late.body.code).toBe('REFUND_NOT_LATEST');
    });

    it('refuses when the end date was changed by hand, and stays inside the tenant', async () => {
      const s = await sub();
      const paid = await renew(admin.token, s.id);
      await t.db.subscriber.update({ where: { id: s.id }, data: { expiresAt: new Date(Date.now() + 5 * 86_400_000) } });
      const res = await refund(admin.token, s.id, paid.body.transactionId);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('REFUND_NOT_LATEST');
      const other = await t.user({ role: 'TENANT_ADMIN', tenantId: (await t.tenant('subrefund-other')).id });
      expect((await refund(other.token, s.id, paid.body.transactionId)).status).toBe(404);
      expect((await refund(admin.token, s.id, '00000000-0000-4000-8000-000000000000')).status).toBe(404);
    });
  });

  describe('usage and quota with an Idempotency-Key', () => {
    const send = (path: 'usage' | 'quota', id: string, body: Record<string, unknown>, k?: string) =>
      t.call('POST', `/subscribers/${id}/${path}`, { token: admin.token, ...(k && { headers: { 'idempotency-key': k } }), body });

    it('needs a key', async () => {
      const s = await sub();
      expect((await send('usage', s.id, { usedMiB: 10 })).status).toBe(400);
      expect((await send('quota', s.id, { extraMiB: 10 })).status).toBe(400);
    });

    it('applies a retried request once, and says it was a replay', async () => {
      const s = await sub();
      const k = key();
      const first = await send('usage', s.id, { mode: 'add', usedMiB: 100 }, k);
      expect(first.status).toBe(201);
      expect(first.body.replayed).toBeUndefined();
      const retry = await send('usage', s.id, { mode: 'add', usedMiB: 100 }, k);
      expect(retry.status).toBe(201);
      expect(retry.body.replayed).toBe(true);
      expect((await get(s.id)).quota.data.usedBytes).toBe(100 * MIB); // not 200
      const kq = key();
      await send('quota', s.id, { extraMiB: 40 }, kq);
      await send('quota', s.id, { extraMiB: 40 }, kq);
      expect((await get(s.id)).quota.data.usedBytes).toBe(60 * MIB);
      expect(await t.db.auditLog.count({ where: { entityId: s.id, action: { in: ['subscriber.usage', 'subscriber.quota'] } } })).toBe(2);
    });

    it('refuses the same key for a different request, and a new key applies again', async () => {
      const s = await sub();
      const k = key();
      await send('usage', s.id, { usedMiB: 10 }, k);
      const clash = await send('usage', s.id, { usedMiB: 20 }, k);
      expect(clash.status).toBe(409);
      expect(clash.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      await send('usage', s.id, { usedMiB: 10 }, key());
      expect((await get(s.id)).quota.data.usedBytes).toBe(20 * MIB);
    });

    it('applies once when the same request arrives twice at the same moment', async () => {
      const s = await sub();
      const k = key();
      const both = await Promise.all([send('usage', s.id, { usedMiB: 50 }, k), send('usage', s.id, { usedMiB: 50 }, k)]);
      expect(both.map((r) => r.status)).toEqual([201, 201]);
      expect((await get(s.id)).quota.data.usedBytes).toBe(50 * MIB);
    });
  });
});
