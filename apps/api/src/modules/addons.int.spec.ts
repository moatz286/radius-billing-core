import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('add-on packages', () => {
  let t: TestApp;
  let tenantA: { id: string };
  let adminA: { token: string };
  let adminB: { token: string };
  let plan: any; // price 1000, 1000 MiB, 30 days
  let n = 0;
  const key = () => `addon-key-${++n}-${Date.now()}`;
  const MIB = 1048576;

  beforeAll(async () => {
    t = await startTestApp('radius_api_addons_test');
    tenantA = await t.tenant('addons-a');
    adminA = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantA.id });
    adminB = await t.user({ role: 'TENANT_ADMIN', tenantId: (await t.tenant('addons-b')).id });
    plan = await t.plan(adminA.token, { code: 'AOHOME', price: '1000', validitySeconds: 30 * 86_400, dataMiB: 1000 });
  }, 180_000);
  afterAll(() => t?.close());

  const addOn = async (o: Record<string, unknown> = {}) => (await t.call('POST', '/addons', { token: adminA.token, body: { code: `AO${++n}`, name: 'Extra', price: '200', extraMiB: 500, ...o } })).body;
  const sub = async (token = adminA.token, o: Record<string, unknown> = {}) =>
    (await t.call('POST', '/subscribers', { token, headers: { 'idempotency-key': key() }, body: { username: `ao${++n}${Date.now() % 100000}`, fullName: 'A', planId: plan.id, ...o } })).body.subscriber;
  const buy = (token: string, id: string, body: Record<string, unknown>, k = key()) => t.call('POST', `/subscribers/${id}/addons`, { token, headers: { 'idempotency-key': k }, body });

  describe('the catalog', () => {
    it('creates, lists, edits and switches off', async () => {
      const res = await t.call('POST', '/addons', { token: adminA.token, body: { code: 'GB5', name: '5 GB', price: 300, extraMiB: 5120 } });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ code: 'GB5', price: '300.00', extraMiB: 5120, extraSeconds: null, isActive: true });
      const patched = await t.call('PATCH', `/addons/${res.body.id}`, { token: adminA.token, body: { price: '350', extraSeconds: 3600 } });
      expect(patched.body).toMatchObject({ price: '350.00', extraMiB: 5120, extraSeconds: 3600 });
      await t.call('PATCH', `/addons/${res.body.id}`, { token: adminA.token, body: { isActive: false } });
      const r = await t.reseller({ tenantId: tenantA.id });
      expect((await t.call('GET', '/addons', { token: adminA.token })).body.map((a: any) => a.code)).toContain('GB5');
      expect((await t.call('GET', '/addons?active=true', { token: adminA.token })).body.map((a: any) => a.code)).not.toContain('GB5');
      expect((await t.call('GET', '/addons', { token: r.token })).body.map((a: any) => a.code)).not.toContain('GB5'); // a seller sees what can be sold
    });
    it('validates, keeps codes unique, and is for admins and their own tenant', async () => {
      const post = (b: Record<string, unknown>, token = adminA.token) => t.call('POST', '/addons', { token, body: b });
      expect((await post({ code: 'X1', name: 'x', price: 10 })).status).toBe(400); // gives nothing
      expect((await post({ code: 'X2', name: 'x', price: -1, extraMiB: 5 })).status).toBe(400);
      expect((await post({ code: 'X3', name: 'x', price: 10, extraMiB: 0 })).status).toBe(400);
      expect((await post({ code: 'bad code', name: 'x', price: 10, extraMiB: 5 })).status).toBe(400);
      await post({ code: 'DUP', name: 'x', price: 10, extraMiB: 5 });
      expect((await post({ code: 'DUP', name: 'y', price: 10, extraMiB: 5 })).status).toBe(409);
      expect((await post({ code: 'DUP', name: 'y', price: 10, extraMiB: 5 }, adminB.token)).status).toBe(201); // another tenant, another catalog
      const r = await t.reseller({ tenantId: tenantA.id });
      expect((await post({ code: 'R1', name: 'x', price: 10, extraMiB: 5 }, r.token)).status).toBe(403);
      const one = await addOn({ extraSeconds: null });
      expect((await t.call('PATCH', `/addons/${one.id}`, { token: adminA.token, body: { extraMiB: null } })).status).toBe(409); // would give nothing
      expect((await t.call('PATCH', `/addons/${one.id}`, { token: adminB.token, body: { price: '1' } })).status).toBe(404);
    });
  });

  describe('buying one', () => {
    it('charges the price and grants the data for the rest of the period', async () => {
      const s = await sub();
      const a = await addOn({ price: '200', extraMiB: 500 });
      const res = await buy(adminA.token, s.id, { addOnId: a.id });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ total: '0.00', retailTotal: '200.00', addOn: { code: a.code, extraMiB: 500 } });
      expect(res.body.subscriber.quota.data).toMatchObject({ usedBytes: 0, remainingBytes: 1500 * MIB });
      const tx = await t.db.transaction.findUniqueOrThrow({ where: { id: res.body.transactionId } });
      expect(tx).toMatchObject({ type: 'SUBSCRIPTION', subscriberId: s.id });
      expect(tx.amount.toFixed(2)).toBe('-200.00');
      expect(tx.meta).toMatchObject({ kind: 'ADDON', addOnCode: a.code });
      const detail = (await t.call('GET', `/subscribers/${s.id}`, { token: adminA.token })).body;
      expect(detail.renewals.map((r: any) => r.amount)).toEqual(['-200.00', '-1000.00']);
    });
    it('grants time as well, and several can be bought', async () => {
      const timed = await t.plan(adminA.token, { code: 'AOTIME', price: '10', uptimeSeconds: 3600, dataMiB: null });
      const s = await sub(adminA.token, { planId: timed.id });
      const a = await addOn({ extraMiB: null, extraSeconds: 1800 });
      await buy(adminA.token, s.id, { addOnId: a.id });
      const second = await buy(adminA.token, s.id, { addOnId: a.id });
      expect(second.body.subscriber.quota.time).toMatchObject({ remainingSeconds: 3600 + 3600 });
    });
    it('is gone at the next renewal', async () => {
      const s = await sub();
      await buy(adminA.token, s.id, { addOnId: (await addOn()).id });
      await t.call('POST', `/subscribers/${s.id}/renew`, { token: adminA.token, headers: { 'idempotency-key': key() }, body: {} });
      expect((await t.call('GET', `/subscribers/${s.id}`, { token: adminA.token })).body.quota.data.remainingBytes).toBe(1000 * MIB);
    });
    it('does not charge or grant twice on a retry, and refuses the key for another add-on', async () => {
      const s = await sub();
      const a = await addOn();
      const k = key();
      const first = await buy(adminA.token, s.id, { addOnId: a.id }, k);
      const again = await buy(adminA.token, s.id, { addOnId: a.id }, k);
      expect(again.body).toMatchObject({ replayed: true, transactionId: first.body.transactionId });
      expect(again.body.subscriber.quota.data.remainingBytes).toBe(1500 * MIB);
      expect(await t.db.transaction.count({ where: { subscriberId: s.id } })).toBe(2);
      expect((await buy(adminA.token, s.id, { addOnId: (await addOn()).id }, k)).body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect((await t.call('POST', `/subscribers/${s.id}/addons`, { token: adminA.token, body: { addOnId: a.id } })).status).toBe(400); // no key
    });
    it('takes cash or the customer\'s balance, like a renewal', async () => {
      const s = await sub();
      const a = await addOn({ price: '200' });
      expect((await buy(adminA.token, s.id, { addOnId: a.id, tender: { method: 'CASH', received: '100' } })).body.code).toBe('TENDER_TOO_LOW');
      expect((await buy(adminA.token, s.id, { addOnId: a.id, tender: { method: 'CASH', received: '250' } })).body.tender).toEqual({ method: 'CASH', received: '250.00', change: '50.00' });
      const poor = await buy(adminA.token, s.id, { addOnId: a.id, payWith: 'BALANCE' });
      expect(poor.status).toBe(402);
      expect(poor.body.code).toBe('SUBSCRIBER_BALANCE_INSUFFICIENT');
      await t.call('POST', `/subscribers/${s.id}/balance`, { token: adminA.token, headers: { 'idempotency-key': key() }, body: { amount: 500 } });
      const ok = await buy(adminA.token, s.id, { addOnId: a.id, payWith: 'BALANCE' });
      expect(ok.body.subscriber.balance).toBe('300.00');
      expect((await t.call('GET', `/subscribers/${s.id}/ledger`, { token: adminA.token })).body.items[0]).toMatchObject({ kind: 'ADDON', amount: '-200.00', transactionId: ok.body.transactionId });
      expect((await buy(adminA.token, s.id, { addOnId: a.id, payWith: 'BALANCE', tender: { method: 'CASH', received: '200' } })).status).toBe(400);
    });
    it('a reseller pays the wallet at their discount, and a refusal leaves everything untouched', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '1250', creditLimit: '0', discountPct: '10' });
      const s = await sub(r.token); // 900 -> wallet 350
      const a = await addOn({ price: '200' }); // 180
      const ok = await buy(r.token, s.id, { addOnId: a.id });
      expect(ok.body).toMatchObject({ total: '180.00', balance: '170.00' });
      const dear = await addOn({ price: '1000' }); // 900 > 170
      const refused = await buy(r.token, s.id, { addOnId: dear.id });
      expect(refused.status).toBe(402);
      expect((await t.db.reseller.findUniqueOrThrow({ where: { id: r.id } })).balance.toFixed(2)).toBe('170.00');
      expect((await t.call('GET', `/subscribers/${s.id}`, { token: r.token })).body.quota.data.remainingBytes).toBe(1500 * MIB); // only the first add-on
    });
    it('needs an active subscriber and an active add-on of the same tenant', async () => {
      const a = await addOn();
      const pending = (await t.call('POST', '/subscribers', { token: adminA.token, body: { username: `pend${++n}${Date.now() % 100000}`, fullName: 'P', planId: plan.id, activate: false } })).body.subscriber;
      expect((await buy(adminA.token, pending.id, { addOnId: a.id })).body.code).toBe('SUBSCRIBER_NOT_ACTIVE');
      const s = await sub();
      await t.call('PATCH', `/addons/${a.id}`, { token: adminA.token, body: { isActive: false } });
      expect((await buy(adminA.token, s.id, { addOnId: a.id })).status).toBe(404);
      const theirs = (await t.call('POST', '/addons', { token: adminB.token, body: { code: 'THEIRS', name: 'x', price: 1, extraMiB: 1 } })).body;
      expect((await buy(adminA.token, s.id, { addOnId: theirs.id })).status).toBe(404);
      expect((await buy(adminB.token, s.id, { addOnId: theirs.id })).status).toBe(404); // not their subscriber
      const r = await t.reseller({ tenantId: tenantA.id });
      expect((await buy(r.token, s.id, { addOnId: (await addOn()).id })).status).toBe(404); // not their customer
    });
  });
});
