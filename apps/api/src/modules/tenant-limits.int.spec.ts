import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

const WG = (n: number) => `${String(n).padStart(43, 'B')}=`;

describe.skipIf(!TEST_DB_URL)('package limits', () => {
  let t: TestApp;
  let tenant: { id: string };
  let other: { id: string };
  let admin: { token: string };
  let root: { token: string };
  let plan: any;
  let n = 0;
  const setLimits = (id: string, body: Record<string, unknown>) => t.call('PUT', `/tenants/${id}/limits`, { token: root.token, body: { subscribers: null, servers: null, cardsPerMonth: null, ...body } });
  const addSub = () => t.call('POST', '/subscribers', { token: admin.token, headers: { 'idempotency-key': `lim-${++n}-${Date.now()}` }, body: { username: `lim${n}${Date.now()}`, fullName: 'Ali', planId: plan.id } });
  const addNas = () => t.call('POST', '/nas', { token: admin.token, body: { shortname: `R${++n}`, tunnelIp: `10.201.${n}.2`, wgPublicKey: WG(200 + n) } });
  const batch = (quantity: number) => t.call('POST', '/voucher-batches', { token: admin.token, body: { planId: plan.id, quantity } });

  beforeAll(async () => {
    process.env.WG_HUB_PUBLIC_KEY = `${'H'.repeat(43)}=`;
    process.env.WG_HUB_ENDPOINT = 'hub.example.com:51820';
    process.env.WG_HUB_TUNNEL_IP = '10.200.0.1';
    t = await startTestApp('radius_api_limits_test');
    tenant = await t.tenant('limits');
    other = await t.tenant('limits-other');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    root = await t.user({ role: 'SUPER_ADMIN' });
    plan = await t.plan(admin.token, { code: 'LIM', price: '100' });
  }, 180_000);
  afterAll(() => {
    delete process.env.WG_HUB_PUBLIC_KEY;
    delete process.env.WG_HUB_ENDPOINT;
    delete process.env.WG_HUB_TUNNEL_IP;
    return t?.close();
  });

  it('has no limits until a super admin sets them, and only a super admin sets them', async () => {
    const mine = await t.call('GET', '/limits', { token: admin.token });
    expect(mine.body.limits).toEqual({ subscribers: null, servers: null, cardsPerMonth: null });
    expect((await t.call('PUT', `/tenants/${tenant.id}/limits`, { token: admin.token, body: { subscribers: 1, servers: 1, cardsPerMonth: 1 } })).status).toBe(403);
    const set = await setLimits(tenant.id, { subscribers: 2, servers: 1, cardsPerMonth: 10 });
    expect(set.body.limits).toEqual({ subscribers: 2, servers: 1, cardsPerMonth: 10 });
    expect((await t.call('GET', '/limits', { token: admin.token })).body.limits.subscribers).toBe(2);
  });

  it('refuses a customer past the limit, with a code, and counts a trashed one as free room', async () => {
    const a = await addSub();
    const b = await addSub();
    expect([a.status, b.status]).toEqual([201, 201]);
    const c = await addSub();
    expect(c.status).toBe(409);
    expect(c.body).toMatchObject({ code: 'LIMIT_REACHED', limit: 'subscribers', max: 2, used: 2 });
    expect((await t.call('GET', '/limits', { token: admin.token })).body.usage.subscribers).toBe(2);
    expect((await t.call('DELETE', `/subscribers/${a.body.subscriber.id}`, { token: admin.token })).status).toBeLessThan(300);
    expect((await addSub()).status).toBe(201);
  });

  it('refuses a second device past a limit of one', async () => {
    expect((await addNas()).status).toBe(201);
    const second = await addNas();
    expect(second.status).toBe(409);
    expect(second.body).toMatchObject({ code: 'LIMIT_REACHED', limit: 'servers' });
  });

  it('counts cards made this month and refuses a batch that would pass the limit', async () => {
    expect((await batch(6)).status).toBe(201);
    expect((await batch(5)).status).toBe(409);
    expect((await batch(4)).status).toBe(201);
    expect((await t.call('GET', '/limits', { token: admin.token })).body.usage.cardsPerMonth).toBe(10);
  });

  it('leaves another provider alone, and a null limit means no limit', async () => {
    const o = await t.user({ role: 'TENANT_ADMIN', tenantId: other.id });
    const p = await t.plan(o.token, { code: 'OTH', price: '10' });
    for (let i = 0; i < 3; i++) expect((await t.call('POST', '/subscribers', { token: o.token, headers: { 'idempotency-key': `o-${i}-${Date.now()}` }, body: { username: `o${i}${Date.now()}`, fullName: 'X', planId: p.id } })).status).toBe(201);
    await setLimits(tenant.id, { subscribers: null });
    expect((await addSub()).status).toBe(201);
  });
});
