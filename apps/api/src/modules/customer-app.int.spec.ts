import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('customer app', () => {
  let t: TestApp;
  let tenant: { id: string };
  let admin: { id: string; token: string };
  let owner: { token: string };
  let otherAdmin: { token: string };
  let plan: any;
  let n = 0;
  const key = () => `app-key-${++n}-${Date.now()}`;
  const PW = 'secret-pass1';
  const settings = (body: Record<string, unknown>) => t.call('PATCH', '/settings/customer-app', { token: owner.token, body: { tenantId: tenant.id, ...body } });
  const make = async (token = admin.token, o: Record<string, unknown> = {}) =>
    (await t.call('POST', '/subscribers', { token, headers: { 'idempotency-key': key() }, body: { username: `cu${++n}${Date.now() % 100000}`, fullName: 'Cust', planId: plan.id, password: PW, notes: 'INTERNAL NOTE', ...o } })).body.subscriber;
  const topup = (token: string, id: string, amount: string) => t.call('POST', `/subscribers/${id}/balance`, { token, headers: { 'idempotency-key': key() }, body: { amount } });
  const login = (username: string, password = PW) => t.call('POST', '/app/login', { body: { username, password } });
  const signIn = async (username: string) => (await login(username)).body.accessToken as string;

  beforeAll(async () => {
    t = await startTestApp('radius_api_customerapp_test');
    tenant = await t.tenant('customerapp');
    const other = await t.tenant('customerapp-other');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    owner = await t.user({ role: 'SUPER_ADMIN' });
    otherAdmin = await t.user({ role: 'TENANT_ADMIN', tenantId: other.id });
    plan = await t.plan(admin.token, { code: 'APP', name: 'Home 10', price: '1000', validitySeconds: 30 * 86_400, dataMiB: 10_240 });
  }, 180_000);
  afterAll(() => t?.close());

  it('has the provider\'s switches: off to begin with, changed one at a time, and the admin\'s own', async () => {
    const first = await t.call('GET', '/settings/customer-app', { token: admin.token });
    expect(first.body).toEqual({ enabled: false, viewUsage: true, viewLedger: true, renew: false, buyAddOns: false, changePassword: true });
    expect((await settings({ renew: true })).body).toMatchObject({ enabled: false, renew: true, viewUsage: true });
    expect((await settings({})).status).toBe(400);
    expect((await settings({ renew: 'yes' })).status).toBe(400);
    const r = await t.reseller({ tenantId: tenant.id, balance: '1' });
    expect((await t.call('GET', '/settings/customer-app', { token: r.token })).status).toBe(403);
    expect((await t.call('GET', '/settings/customer-app', { token: otherAdmin.token })).body.renew).toBe(false); // another provider's own
    await settings({ renew: false });
  });

  it('does not let anyone in while the provider has not switched the app on', async () => {
    const s = await make();
    const res = await login(s.username);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('APP_NOT_ENABLED');
  });

  it('signs a customer in with their RADIUS login, and refuses a wrong or unknown one the same way', async () => {
    await settings({ enabled: true });
    const s = await make();
    const ok = await login(s.username);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ tokenType: 'Bearer' });
    expect(ok.body.expiresIn).toBeGreaterThan(11 * 3600);
    expect((await login(s.username.toUpperCase())).status).toBe(200); // names are lowercase in the database
    const wrong = await login(s.username, 'not-the-password');
    const unknown = await login('nobody-here', PW);
    expect([wrong.status, unknown.status]).toEqual([401, 401]);
    expect(wrong.body.message).toBe(unknown.body.message);
  });

  it('locks an account after five wrong passwords, for a while, even against the right one', async () => {
    const s = await make();
    for (let i = 0; i < 5; i++) expect((await login(s.username, `wrong-${i}`)).status).toBe(401);
    const locked = await login(s.username);
    expect(locked.status).toBe(429);
    expect(locked.body.code).toBe('APP_ACCOUNT_LOCKED');
    const other = await make();
    expect((await login(other.username)).status).toBe(200); // only that account
  });

  it('turns away a suspended or deleted account', async () => {
    const dis = await make();
    const gone = await make();
    await t.call('POST', `/subscribers/${dis.id}/disable`, { token: admin.token });
    await t.call('DELETE', `/subscribers/${gone.id}`, { token: admin.token });
    const a = await login(dis.username);
    expect(a.status).toBe(409);
    expect(a.body.code).toBe('SUBSCRIBER_DISABLED');
    expect((await login(gone.username)).status).toBe(401);
  });

  it('shows the customer their own account and nothing the provider keeps private', async () => {
    const s = await make();
    await topup(admin.token, s.id, '250');
    const token = await signIn(s.username);
    const me = (await t.call('GET', '/app/me', { token })).body;
    expect(me).toMatchObject({ username: s.username, fullName: 'Cust', status: 'ACTIVE', balance: '250.00', plan: { code: 'APP', name: 'Home 10', price: '1000.00', dataMiB: 10_240 }, permissions: { viewUsage: true, renew: false } });
    expect(me.usage).toBeDefined();
    expect(me.quota.data.capBytes).toBe(10_240 * 1048576);
    const text = JSON.stringify(me);
    for (const hidden of ['INTERNAL NOTE', 'resellerId', 'resellerName', 'staticIp', 'boundMac', 'tenantId', PW]) expect(text).not.toContain(hidden);
    await settings({ viewUsage: false });
    const less = (await t.call('GET', '/app/me', { token })).body;
    expect(less.usage).toBeUndefined();
    expect(less.quota).toBeUndefined();
    await settings({ viewUsage: true });
  });

  it('shows a ledger without the staff who made each line, when the provider allows it', async () => {
    const s = await make();
    await topup(admin.token, s.id, '300');
    const token = await signIn(s.username);
    const res = (await t.call('GET', '/app/ledger', { token })).body;
    expect(res.balance).toBe('300.00');
    expect(res.items[0]).toEqual({ id: expect.any(String), kind: 'TOPUP', amount: '300.00', balanceAfter: '300.00', createdAt: expect.any(String) });
    await settings({ viewLedger: false });
    const denied = await t.call('GET', '/app/ledger', { token });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ code: 'APP_PERMISSION_DENIED', permission: 'viewLedger' });
    await settings({ viewLedger: true });
  });

  it('renews from the balance only when the provider allows it, never into debt, and once per Idempotency-Key', async () => {
    const s = await make();
    const token = await signIn(s.username);
    const renew = (k: string, body: Record<string, unknown> = {}) => t.call('POST', '/app/renew', { token, headers: { 'idempotency-key': k }, body });
    const denied = await renew(key());
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('APP_PERMISSION_DENIED');
    await settings({ renew: true });
    expect((await t.call('POST', '/app/renew', { token, body: {} })).status).toBe(400); // needs a key
    const broke = await renew(key());
    expect(broke.status).toBe(402);
    expect(broke.body.code).toBe('SUBSCRIBER_BALANCE_INSUFFICIENT');
    await topup(admin.token, s.id, '2500');
    const before = new Date((await t.call('GET', '/app/me', { token })).body.expiresAt).getTime();
    const k = key();
    const ok = await renew(k, { periods: 2 });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ balance: '500.00', charged: '2000.00', status: 'ACTIVE' });
    expect(new Date(ok.body.expiresAt).getTime()).toBeGreaterThan(before + 59 * 86_400_000);
    expect((await renew(k, { periods: 2 })).body.replayed).toBe(true);
    expect((await t.call('GET', '/app/me', { token })).body.balance).toBe('500.00'); // charged once
    expect((await renew(key(), { periods: 13 })).status).toBe(400);
    await settings({ renew: false });
  });

  it('charges the reseller\'s wallet at cost when their customer renews', async () => {
    await settings({ renew: true });
    const r = await t.reseller({ tenantId: tenant.id, balance: '5000', discountPct: '10' });
    const s = await make(r.token);
    await topup(r.token, s.id, '1000');
    const token = await signIn(s.username);
    const wallet = async () => (await t.db.reseller.findUniqueOrThrow({ where: { id: r.id } })).balance.toFixed(2);
    expect(await wallet()).toBe('4100.00'); // the first period cost 900
    expect((await t.call('POST', '/app/renew', { token, headers: { 'idempotency-key': key() }, body: {} })).status).toBe(200);
    expect(await wallet()).toBe('3200.00');
    expect((await t.call('GET', '/app/me', { token })).body.balance).toBe('0.00');
    await settings({ renew: false });
  });

  it('buys an add-on from the balance when allowed', async () => {
    const addOn = (await t.call('POST', '/addons', { token: admin.token, body: { code: 'EXTRA5', name: '5 GB more', price: '300', extraMiB: 5120 } })).body;
    const s = await make();
    await topup(admin.token, s.id, '400');
    const token = await signIn(s.username);
    const buy = (k = key()) => t.call('POST', '/app/addons', { token, headers: { 'idempotency-key': k }, body: { addOnId: addOn.id } });
    expect((await buy()).status).toBe(403);
    await settings({ buyAddOns: true });
    const list = (await t.call('GET', '/app/addons', { token })).body;
    expect(list).toEqual([{ id: addOn.id, name: '5 GB more', price: '300.00', extraMiB: 5120, extraSeconds: null }]);
    const k = key();
    const ok = await buy(k);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ balance: '100.00', charged: '300.00' });
    expect((await buy(k)).body.replayed).toBe(true);
    expect((await buy()).status).toBe(402); // 100 left
    expect((await t.call('GET', '/app/me', { token })).body.quota.data.remainingBytes).toBe((10_240 + 5120) * 1048576);
    await settings({ buyAddOns: false });
  });

  it('changes the password with the current one, and ends every earlier session', async () => {
    const s = await make();
    const old = await signIn(s.username);
    const bad = await t.call('POST', '/app/password', { token: old, body: { currentPassword: 'nope-nope', newPassword: 'brand-new-pass' } });
    expect(bad.status).toBe(401);
    expect((await t.call('POST', '/app/password', { token: old, body: { currentPassword: PW, newPassword: 'short' } })).status).toBe(400);
    const ok = await t.call('POST', '/app/password', { token: old, body: { currentPassword: PW, newPassword: 'brand-new-pass' } });
    expect(ok.body).toEqual({ changed: true, signInAgain: true });
    expect((await t.call('GET', '/app/me', { token: old })).status).toBe(401);
    expect((await login(s.username)).status).toBe(401);
    expect((await login(s.username, 'brand-new-pass')).status).toBe(200);
    expect((await t.db.radcheck.findFirstOrThrow({ where: { username: s.username, attribute: 'Cleartext-Password' } })).value).toBe('brand-new-pass');
    await settings({ changePassword: false });
    const again = await signIn2(s.username, 'brand-new-pass');
    expect((await t.call('POST', '/app/password', { token: again, body: { currentPassword: 'brand-new-pass', newPassword: 'another-one-1' } })).status).toBe(403);
    await settings({ changePassword: true });
  });

  async function signIn2(username: string, password: string) {
    return (await login(username, password)).body.accessToken as string;
  }

  it('keeps the two kinds of token apart', async () => {
    const s = await make();
    const customer = await signIn(s.username);
    // A customer's token opens nothing of the staff's.
    for (const [m, p] of [['GET', '/subscribers'], ['GET', '/wallet'], ['GET', '/plans'], ['GET', '/settings/customer-app'], ['GET', '/reports/sales']] as const) {
      expect((await t.call(m, p, { token: customer })).status).toBe(401);
    }
    // A staff token opens nothing of the customer's.
    for (const p of ['/app/me', '/app/ledger']) expect((await t.call('GET', p, { token: admin.token })).status).toBe(401);
    expect((await t.call('GET', '/app/me')).status).toBe(401);
    expect((await t.call('GET', '/app/me', { token: `${customer}x` })).status).toBe(401);
  });

  it('stops a session when the account is suspended or deleted, or the app is switched off', async () => {
    const dis = await make();
    const gone = await make();
    const live = await make();
    const [a, b, c] = await Promise.all([signIn(dis.username), signIn(gone.username), signIn(live.username)]);
    await t.call('POST', `/subscribers/${dis.id}/disable`, { token: admin.token });
    await t.call('DELETE', `/subscribers/${gone.id}`, { token: admin.token });
    expect((await t.call('GET', '/app/me', { token: a })).status).toBe(409);
    expect((await t.call('GET', '/app/me', { token: b })).status).toBe(401);
    expect((await t.call('GET', '/app/me', { token: c })).status).toBe(200);
    await settings({ enabled: false });
    expect((await t.call('GET', '/app/me', { token: c })).status).toBe(403);
    await settings({ enabled: true });
  });
});
