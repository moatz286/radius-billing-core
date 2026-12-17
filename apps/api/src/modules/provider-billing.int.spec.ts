import { runProviderBilling } from '@app/radius';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

const DAY = 86_400_000;

describe.skipIf(!TEST_DB_URL)('provider billing', () => {
  let t: TestApp;
  let root: { token: string };
  let n = 0;
  const reg = async (tier = 'P100') => {
    const email = `bill${++n}@example.com`;
    const res = await t.call('POST', '/signup', { body: { companyName: `Bill Net ${n}`, contactName: 'Omar', email, phone: '+249911111111', password: 'a-long-password-1', tier } });
    expect(res.status).toBe(201);
    const login = await t.call('POST', '/auth/login', { body: { email, password: 'a-long-password-1' } });
    const tenant = await t.db.tenant.findFirstOrThrow({ where: { slug: res.body.slug } });
    return { token: login.body.accessToken as string, email, tenant };
  };

  beforeAll(async () => {
    t = await startTestApp('radius_api_provider_billing_test');
    root = await t.user({ role: 'SUPER_ADMIN' });
  }, 180_000);
  afterAll(() => t?.close());

  it('a sign-up starts billing: the package price, one open invoice due after the trial', async () => {
    const p = await reg('P150');
    const b = await t.call('GET', '/billing', { token: p.token });
    expect(b.body.billing).toMatchObject({ tier: 'P150', price: '80000', suspendedForDebt: false });
    expect(b.body.invoices).toHaveLength(1);
    expect(b.body.invoices[0]).toMatchObject({ status: 'OPEN', amount: '80000', tier: 'P150' });
    expect(b.body.owing).toBe('80000.00');
    const due = new Date(b.body.nextDueAt).getTime() - Date.now();
    expect(due).toBeGreaterThan(6 * DAY);
    expect(due).toBeLessThan(8 * DAY);
  });

  it('only a super admin records payments', async () => {
    const p = await reg();
    const inv = (await t.call('GET', '/billing', { token: p.token })).body.invoices[0];
    expect((await t.call('POST', `/provider-invoices/${inv.id}/pay`, { token: p.token, body: {} })).status).toBe(403);
    expect((await t.call('GET', '/provider-invoices', { token: p.token })).status).toBe(403);
    const paid = await t.call('POST', `/provider-invoices/${inv.id}/pay`, { token: root.token, body: { method: 'BANKAK', reference: 'TX-1' } });
    expect(paid.status).toBe(201);
    expect(paid.body).toMatchObject({ status: 'PAID', method: 'BANKAK', reference: 'TX-1' });
    expect((await t.call('POST', `/provider-invoices/${inv.id}/pay`, { token: root.token, body: {} })).status).toBe(409);
    expect((await t.call('GET', '/billing', { token: p.token })).body.owing).toBe('0.00');
  });

  it('issues next month’s invoice a week before the paid month ends, once', async () => {
    const p = await reg();
    const first = (await t.call('GET', '/billing', { token: p.token })).body.invoices[0];
    await t.call('POST', `/provider-invoices/${first.id}/pay`, { token: root.token, body: {} });
    expect((await runProviderBilling(t.db, new Date(Date.now() + 5 * DAY))).issued).toBe(0); // 25 days left: too early
    const soon = new Date(Date.now() + 25 * DAY);
    const r = await runProviderBilling(t.db, soon);
    expect(r.issued).toBeGreaterThanOrEqual(1);
    expect((await runProviderBilling(t.db, soon)).issued).toBe(0); // idempotent
    const list = (await t.call('GET', '/billing', { token: p.token })).body.invoices;
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ status: 'OPEN', periodStart: first.periodEnd });
  });

  it('suspends a provider that has not paid past the grace, shuts it out, and paying lets it back in', async () => {
    const p = await reg();
    const inv = (await t.call('GET', '/billing', { token: p.token })).body.invoices[0];
    // due in 7 days + 3 days grace: not yet at day 9, suspended at day 11
    await runProviderBilling(t.db, new Date(Date.now() + 9 * DAY));
    expect((await t.db.tenant.findUniqueOrThrow({ where: { id: p.tenant.id } })).status).toBe('ACTIVE');
    const r = await runProviderBilling(t.db, new Date(Date.now() + 11 * DAY));
    expect(r.suspended).toBeGreaterThanOrEqual(1);
    expect((await t.db.tenant.findUniqueOrThrow({ where: { id: p.tenant.id } })).status).toBe('SUSPENDED');
    expect((await t.call('GET', '/billing', { token: p.token })).status).toBe(401);
    expect((await t.call('POST', '/auth/login', { body: { email: p.email, password: 'a-long-password-1' } })).status).toBe(401);
    const paid = await t.call('POST', `/provider-invoices/${inv.id}/pay`, { token: root.token, body: {} });
    expect(paid.body.suspensionLifted).toBe(true);
    expect((await t.call('POST', '/auth/login', { body: { email: p.email, password: 'a-long-password-1' } })).status).toBe(200);
  });

  it('does not lift a suspension a super admin set by hand', async () => {
    const p = await reg();
    const inv = (await t.call('GET', '/billing', { token: p.token })).body.invoices[0];
    await t.call('PATCH', `/tenants/${p.tenant.id}`, { token: root.token, body: { status: 'SUSPENDED' } });
    await t.call('POST', `/provider-invoices/${inv.id}/pay`, { token: root.token, body: {} });
    expect((await t.db.tenant.findUniqueOrThrow({ where: { id: p.tenant.id } })).status).toBe('SUSPENDED');
  });

  it('puts a hand-made provider on a package: limits, price override and a first invoice', async () => {
    const tenant = await t.tenant('hand-made');
    const set = await t.call('PUT', `/tenants/${tenant.id}/billing`, { token: root.token, body: { tier: 'P200', price: 99000 } });
    expect(set.status).toBe(200);
    expect(set.body.billing).toMatchObject({ tier: 'P200', price: '99000' });
    expect(set.body.invoices).toHaveLength(1);
    expect((await t.call('GET', `/limits?tenantId=${tenant.id}`, { token: root.token })).body.limits).toEqual({ subscribers: 220, servers: 3, cardsPerMonth: 13200 });
    expect((await t.call('PUT', `/tenants/${tenant.id}/billing`, { token: root.token, body: { tier: 'NOPE' } })).status).toBe(400);
    const again = await t.call('PUT', `/tenants/${tenant.id}/billing`, { token: root.token, body: { tier: 'P250' } });
    expect(again.body.invoices).toHaveLength(1); // changing the package does not add a second first invoice
    const unbilled = await t.tenant('unbilled');
    await runProviderBilling(t.db, new Date(Date.now() + 400 * DAY));
    expect((await t.db.tenant.findUniqueOrThrow({ where: { id: unbilled.id } })).status).toBe('ACTIVE');
  });
});
