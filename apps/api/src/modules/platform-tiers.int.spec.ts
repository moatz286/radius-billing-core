import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('platform packages', () => {
  let t: TestApp;
  let root: { token: string };
  beforeAll(async () => {
    t = await startTestApp('radius_api_tiers_test');
    root = await t.user({ role: 'SUPER_ADMIN' });
  }, 180_000);
  afterAll(() => t?.close());
  const tier = (o = {}) => ({ nameAr: 'باقة', nameEn: 'Pack', subscribers: 100, servers: 2, cards: 1000, giftSubscribers: 10, giftCards: 50, price: 60000, ...o });
  const signup = (code: string, email: string) => t.call('POST', '/signup', { body: { companyName: `Tier ${email}`, contactName: 'O', email, phone: '+249911111111', password: 'a-long-password-1', tier: code } });

  it('starts with the packages the code used to hold, for anyone to read', async () => {
    const r = await t.call('GET', '/platform/tiers');
    expect(r.status).toBe(200);
    expect(r.body).toHaveLength(11);
    expect(r.body[0]).toMatchObject({ code: 'P100', price: '50000', subscribers: 100, giftSubscribers: 10 });
  });

  it('only the owner edits them; a new price reaches new sign-ups and leaves the others alone', async () => {
    const admin = await t.user({ role: 'TENANT_ADMIN', tenantId: (await t.tenant('tiers-a')).id });
    expect((await t.call('PUT', '/platform/tiers/P100', { token: admin.token, body: tier() })).status).toBe(403);
    expect((await signup('P100', 'one@example.test')).status).toBe(201);
    expect((await t.call('PUT', '/platform/tiers/P100', { token: root.token, body: tier() })).body).toMatchObject({ price: '60000' });
    expect((await signup('P100', 'two@example.test')).status).toBe(201);
    const prices = (await t.db.providerBilling.findMany({ where: { tier: 'P100' }, orderBy: { createdAt: 'asc' } })).map((b) => b.price.toString());
    expect(prices).toEqual(['50000', '60000']);
  });

  it('a new package can be chosen; one that is off cannot, but stays for the owner', async () => {
    expect((await t.call('PUT', '/platform/tiers/STARTER', { token: root.token, body: tier() })).status).toBe(200);
    expect((await signup('STARTER', 'three@example.test')).status).toBe(201);
    await t.call('PUT', '/platform/tiers/STARTER', { token: root.token, body: tier({ isActive: false }) });
    expect((await signup('STARTER', 'four@example.test')).status).toBe(400);
    const offered = (await t.call('GET', '/platform/tiers')).body.map((x: any) => x.code);
    expect(offered).not.toContain('STARTER');
    expect((await t.call('GET', '/platform/tiers/all', { token: root.token })).body.map((x: any) => x.code)).toContain('STARTER');
  });
});
