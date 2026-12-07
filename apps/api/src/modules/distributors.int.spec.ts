import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('distributor revenue log', () => {
  let t: TestApp;
  let tenant: { id: string };
  let admin: { token: string };
  let otherAdmin: { token: string };
  let plan: any;
  let r: { id: string; token: string };
  let n = 0;
  const key = () => `dist-key-${++n}-${Date.now()}`;
  const today = () => new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 10); // the Khartoum day, which is ahead of UTC for two hours of each day

  beforeAll(async () => {
    t = await startTestApp('radius_api_distributors_test');
    tenant = await t.tenant('distributors');
    const other = await t.tenant('distributors-other');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    otherAdmin = await t.user({ role: 'TENANT_ADMIN', tenantId: other.id });
    plan = await t.plan(admin.token, { code: 'DST', price: '1000' });
    r = await t.reseller({ tenantId: tenant.id, balance: '10000', discountPct: '10', name: 'Zed' });
    const sale = (quantity: number) => t.call('POST', '/pos/sales', { token: r.token, headers: { 'idempotency-key': key() }, body: { planId: plan.id, quantity } });
    expect((await sale(2)).status).toBe(201); // retail 2000, cost 1800
    const one = await sale(1); // retail 1000, cost 900
    expect(one.status).toBe(201);
    const created = await t.call('POST', '/subscribers', { token: r.token, headers: { 'idempotency-key': key() }, body: { username: `dist${Date.now() % 100000}`, fullName: 'D', planId: plan.id } }); // 1000 / 900
    expect(created.status).toBe(201);
    expect((await t.call('POST', `/sales/${one.body.transactionId}/refund`, { token: admin.token })).status).toBe(201);
    expect((await t.call('POST', `/resellers/${r.id}/adjustments`, { token: admin.token, headers: { 'idempotency-key': key() }, body: { amount: '500', reason: 'Cash deposit' } })).status).toBe(201);
  }, 180_000);
  afterAll(() => t?.close());

  it('sums each distributor\'s sales at retail and at cost, less refunds, with the margin they kept', async () => {
    const res = (await t.call('GET', '/reports/distributors', { token: admin.token })).body;
    const row = res.items.find((i: any) => i.resellerId === r.id);
    expect(row).toMatchObject({
      name: 'Zed', discountPct: '10.00', sales: 3, retailTotal: '4000.00', walletCost: '3600.00',
      refunds: 1, refundedRetail: '1000.00', refundedCost: '900.00',
      netRetail: '3000.00', netCost: '2700.00', margin: '300.00', adjustments: '500.00', balance: '7800.00',
    });
    expect(res.totals).toMatchObject({ sales: 3, netRetail: '3000.00', margin: '300.00' });
  });

  it('lists a distributor with no activity, honours the range, and keeps providers apart', async () => {
    const idle = await t.reseller({ tenantId: tenant.id, balance: '50', name: 'Idle' });
    const res = (await t.call('GET', '/reports/distributors', { token: admin.token })).body;
    expect(res.items.find((i: any) => i.resellerId === idle.id)).toMatchObject({ sales: 0, netRetail: '0.00', margin: '0.00', balance: '50.00' });
    const past = (await t.call('GET', '/reports/distributors?from=2020-01-01&to=2020-01-31', { token: admin.token })).body;
    expect(past.items.find((i: any) => i.resellerId === r.id)).toMatchObject({ sales: 0, balance: '7800.00' });
    expect((await t.call('GET', '/reports/distributors', { token: otherAdmin.token })).body.items.map((i: any) => i.resellerId)).not.toContain(r.id);
    expect((await t.call('GET', `/reports/distributors?resellerId=${r.id}`, { token: admin.token })).body.items).toHaveLength(1);
  });

  it('shows a reseller only their own row and log', async () => {
    const other = await t.reseller({ tenantId: tenant.id, balance: '1' });
    const mine = (await t.call('GET', '/reports/distributors', { token: r.token })).body;
    expect(mine.items.map((i: any) => i.resellerId)).toEqual([r.id]);
    expect((await t.call('GET', `/reports/distributors/${other.id}/log`, { token: r.token })).status).toBe(404);
    expect((await t.call('GET', `/reports/distributors/${r.id}/log`, { token: r.token })).status).toBe(200);
  });

  it('logs every line newest first, with both prices, the margin and the balance after', async () => {
    const log = (await t.call('GET', `/reports/distributors/${r.id}/log?from=${today()}&to=${today()}`, { token: admin.token })).body;
    expect(log).toMatchObject({ resellerId: r.id, name: 'Zed' });
    expect(log.items.map((i: any) => i.type)).toEqual(['ADJUSTMENT', 'REFUND', 'SUBSCRIPTION', 'VOUCHER_SALE', 'VOUCHER_SALE']);
    const [adj, refund, sub, one, two] = log.items;
    expect(adj).toMatchObject({ amount: '500.00', retail: null, margin: null, balanceAfter: '7800.00', note: 'Cash deposit' });
    expect(refund).toMatchObject({ amount: '900.00', retail: '-1000.00', margin: '-100.00' });
    expect(sub).toMatchObject({ amount: '-900.00', retail: '1000.00', margin: '100.00', planCode: 'DST', quantity: 1 });
    expect(sub.subscriber).toMatch(/^dist/);
    expect(one).toMatchObject({ amount: '-900.00', retail: '1000.00', margin: '100.00', quantity: 1 });
    expect(two).toMatchObject({ amount: '-1800.00', retail: '2000.00', margin: '200.00', quantity: 2 });
    // The lines add up to the summary.
    const margin = log.items.reduce((s: number, i: any) => s + (i.margin ? Number(i.margin) : 0), 0);
    expect(margin).toBe(300);
  });

  it('filters by type and pages', async () => {
    const sales = (await t.call('GET', `/reports/distributors/${r.id}/log?type=VOUCHER_SALE`, { token: admin.token })).body;
    expect(sales.items).toHaveLength(2);
    const p1 = (await t.call('GET', `/reports/distributors/${r.id}/log?limit=2`, { token: admin.token })).body;
    expect(p1.items).toHaveLength(2);
    expect(p1.nextCursor).toBeTruthy();
    const p2 = (await t.call('GET', `/reports/distributors/${r.id}/log?limit=2&cursor=${p1.nextCursor}`, { token: admin.token })).body;
    expect(p2.items[0].id).not.toBe(p1.items[1].id);
    expect(p2.items).toHaveLength(2);
    expect((await t.call('GET', `/reports/distributors/${r.id}/log`, { token: otherAdmin.token })).status).toBe(404);
  });
});
