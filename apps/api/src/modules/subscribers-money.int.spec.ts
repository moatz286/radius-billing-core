import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('subscriber money in shifts and reports', () => {
  let t: TestApp;
  let tenant: { id: string };
  let admin: { id: string; token: string };
  let plan: any; // 1000
  let n = 0;
  const key = () => `money-key-${++n}-${Date.now()}`;

  beforeAll(async () => {
    t = await startTestApp('radius_api_submoney_test');
    tenant = await t.tenant('submoney');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    plan = await t.plan(admin.token, { code: 'MONEY', price: '1000', validitySeconds: 30 * 86_400 });
  }, 180_000);
  afterAll(() => t?.close());

  const sub = async (token: string) =>
    (await t.call('POST', '/subscribers', { token, headers: { 'idempotency-key': key() }, body: { username: `mn${++n}${Date.now() % 100000}`, fullName: 'M', planId: plan.id } })).body.subscriber;
  const shiftOf = async (token: string, id: string) => (await t.call('GET', `/pos/shifts/${id}`, { token })).body;

  it('counts renewals taken in cash, and cash top-ups, in the cashier\'s expected cash; transfers and balance payments are not cash', async () => {
    const cashier = await t.reseller({ tenantId: tenant.id, balance: '100000', creditLimit: '0' });
    const shift = (await t.call('POST', '/pos/shifts/open', { token: cashier.token, body: { openingFloat: '500' } })).body;
    const s = await sub(cashier.token); // activation: no cash taken (no tender on creation)
    const renew = (body: Record<string, unknown>) => t.call('POST', `/subscribers/${s.id}/renew`, { token: cashier.token, headers: { 'idempotency-key': key() }, body });
    const topup = (amount: string, method?: string) => t.call('POST', `/subscribers/${s.id}/balance`, { token: cashier.token, headers: { 'idempotency-key': key() }, body: { amount, ...(method && { method }) } });

    await renew({ tender: { method: 'CASH', received: '1500' } }); // +1000 cash (1500 handed over, 500 change)
    await topup('300'); // +300 cash (the default method)
    await topup('200', 'TRANSFER'); // not cash
    expect((await renew({ payWith: 'BALANCE' })).status).toBe(402); // only 500 held
    const ok = await renew({ payWith: 'BALANCE', allowDebt: true }); // not cash
    expect(ok.status).toBe(201);

    const live = await shiftOf(cashier.token, shift.id);
    expect(live.totals).toMatchObject({ subscriptionCount: 3, topUps: '300.00', cashTotal: '1300.00', salesCount: 0 });
    expect(live.totals.retailTotal).toBe('3000.00'); // the first activation, the cash renewal, the one renewed on credit (the refused one is not a sale)
    expect(live.expectedCash).toBe('1800.00'); // 500 float + 1300

    const closed = (await t.call('POST', `/pos/shifts/${shift.id}/close`, { token: cashier.token, body: { countedCash: '1750' } })).body;
    expect(closed).toMatchObject({ status: 'CLOSED', expectedCash: '1800.00', variance: '-50.00' });
    // A top-up after closing does not rewrite the closed shift.
    await topup('100');
    expect((await shiftOf(cashier.token, shift.id)).expectedCash).toBe('1800.00');
  });
  it('shows a shift that took only top-ups', async () => {
    const cashier = await t.reseller({ tenantId: tenant.id, balance: '100000' });
    const s = await sub(cashier.token);
    const shift = (await t.call('POST', '/pos/shifts/open', { token: cashier.token, body: { openingFloat: '100' } })).body;
    await t.call('POST', `/subscribers/${s.id}/balance`, { token: cashier.token, headers: { 'idempotency-key': key() }, body: { amount: '250' } });
    const live = await shiftOf(cashier.token, shift.id);
    expect(live.totals).toMatchObject({ topUps: '250.00', cashTotal: '250.00', subscriptionCount: 0 });
    expect(live.expectedCash).toBe('350.00');
  });
  it('takes a top-up with no shift open, and records how it was paid', async () => {
    const s = await sub(admin.token);
    const res = await t.call('POST', `/subscribers/${s.id}/balance`, { token: admin.token, headers: { 'idempotency-key': key() }, body: { amount: '40', method: 'TRANSFER' } });
    expect(res.body.entry).toMatchObject({ method: 'TRANSFER', shiftId: null });
    expect((await t.call('POST', `/subscribers/${s.id}/balance`, { token: admin.token, headers: { 'idempotency-key': key() }, body: { amount: '40', method: 'CHEQUE' } })).status).toBe(400);
  });

  it('counts subscription renewals and add-ons as takings in the reports', async () => {
    const before = (await t.call('GET', '/reports/sales', { token: admin.token })).body;
    const s = await sub(admin.token); // +1000
    const addOn = (await t.call('POST', '/addons', { token: admin.token, body: { code: 'MONEYAO', name: 'x', price: '250', extraMiB: 100 } })).body;
    await t.call('POST', `/subscribers/${s.id}/addons`, { token: admin.token, headers: { 'idempotency-key': key() }, body: { addOnId: addOn.id } }); // +250
    const after = (await t.call('GET', '/reports/sales', { token: admin.token })).body;
    expect(Number(after.total) - Number(before.total)).toBe(1250);
    expect(after.count - before.count).toBe(2);
    const today = (await t.call('GET', '/reports/summary', { token: admin.token })).body.today;
    expect(Number(today.revenue)).toBeGreaterThanOrEqual(1250);
  });
});
