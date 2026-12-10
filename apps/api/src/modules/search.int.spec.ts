import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('search', () => {
  let t: TestApp;
  let tenant: { id: string };
  let admin: { token: string };
  let otherAdmin: { token: string };
  let reseller: { token: string; id: string };
  let plan: any;
  let codes: string[];
  const find = (token: string, q: string) => t.call('GET', `/search?q=${encodeURIComponent(q)}`, { token });

  beforeAll(async () => {
    t = await startTestApp('radius_api_search_test');
    tenant = await t.tenant('search');
    const other = await t.tenant('search-other');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    otherAdmin = await t.user({ role: 'TENANT_ADMIN', tenantId: other.id });
    reseller = await t.reseller({ tenantId: tenant.id, balance: '100000' });
    plan = await t.plan(admin.token, { code: 'SRCH', name: 'Search plan', price: '1000', validitySeconds: 30 * 86_400 });
    await t.call('POST', '/subscribers', { token: admin.token, headers: { 'idempotency-key': `s-${Date.now()}` }, body: { username: 'zainab.home', fullName: 'Zainab Omer', planId: plan.id, password: 'secret-pass1', phone: '0912345678' } });
    codes = (await t.call('POST', '/voucher-batches', { token: admin.token, body: { planId: plan.id, quantity: 2 } })).body.codes;
  }, 180_000);
  afterAll(() => t?.close());

  it('finds a subscriber by name, login or phone in any written form', async () => {
    for (const q of ['zainab', 'ZAINAB', 'omer', 'zainab.home', '0912345678', '+249 91 234 5678']) {
      expect((await find(admin.token, q)).body.subscribers.map((s: any) => s.username), q).toContain('zainab.home');
    }
    expect((await find(admin.token, 'nobody-like-this')).body).toEqual({ subscribers: [], vouchers: [], resellers: [], tickets: [] });
  });

  it('finds a card by the start of its code, tolerating dashes and case', async () => {
    const r = await find(admin.token, codes[0]!.slice(0, 5).toLowerCase());
    expect(r.body.vouchers.map((v: any) => v.code)).toContain(codes[0]);
    expect(r.body.vouchers[0]).toMatchObject({ planName: 'Search plan' });
  });

  it('keeps providers apart, and a reseller sees only their own cards and no resellers', async () => {
    expect((await find(otherAdmin.token, 'zainab')).body.subscribers).toEqual([]);
    expect((await find(otherAdmin.token, codes[0]!.slice(0, 5))).body.vouchers).toEqual([]);
    const r = await find(reseller.token, codes[0]!.slice(0, 5));
    expect(r.status).toBe(200);
    expect(r.body.vouchers).toEqual([]); // the admin's stock is not theirs
    expect(r.body.resellers).toEqual([]);
    expect((await find(reseller.token, 'zainab')).body.subscribers).toEqual([]);
  });

  it('refuses a too-short search and an anonymous caller', async () => {
    expect((await find(admin.token, 'a')).status).toBe(400);
    expect((await t.call('GET', '/search?q=zainab')).status).toBe(401);
  });
});
