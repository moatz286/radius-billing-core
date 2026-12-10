import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('platform notices', () => {
  let t: TestApp;
  let admin: { token: string };
  let owner: { token: string };
  let reseller: { token: string };
  const HOUR = 3_600_000;

  beforeAll(async () => {
    t = await startTestApp('radius_api_notices_test');
    const tenant = await t.tenant('notices');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    owner = await t.user({ role: 'SUPER_ADMIN' });
    reseller = await t.reseller({ tenantId: tenant.id, balance: '1' });
  }, 180_000);
  afterAll(() => t?.close());

  it('the owner posts notices that every signed-in user sees while they are live', async () => {
    const now = Date.now();
    const live = await t.call('POST', '/platform/notices', { token: owner.token, body: { title: 'Maintenance tonight', body: 'From 2 am' } });
    expect(live.status).toBe(201);
    expect(live.body).toMatchObject({ live: true });
    await t.call('POST', '/platform/notices', { token: owner.token, body: { title: 'Later', body: 'x', startsAt: new Date(now + HOUR).toISOString() } });
    await t.call('POST', '/platform/notices', { token: owner.token, body: { title: 'Over', body: 'x', startsAt: new Date(now - 3 * HOUR).toISOString(), endsAt: new Date(now - HOUR).toISOString() } });
    await t.call('POST', '/platform/notices', { token: owner.token, body: { title: 'Off', body: 'x', isActive: false } });
    for (const token of [admin.token, reseller.token, owner.token]) {
      const seen = (await t.call('GET', '/notices', { token })).body.map((n: any) => n.title);
      expect(seen).toEqual(['Maintenance tonight']);
    }
    expect((await t.call('GET', '/platform/notices', { token: owner.token })).body).toHaveLength(4);
  });

  it('only the owner manages them; switching one off or deleting it takes it away', async () => {
    expect((await t.call('GET', '/platform/notices', { token: admin.token })).status).toBe(403);
    expect((await t.call('POST', '/platform/notices', { token: admin.token, body: { title: 'x', body: 'y' } })).status).toBe(403);
    expect((await t.call('GET', '/notices')).status).toBe(401);
    const n = (await t.call('POST', '/platform/notices', { token: owner.token, body: { title: 'Temp', body: 'y' } })).body;
    expect((await t.call('PATCH', `/platform/notices/${n.id}`, { token: owner.token, body: { isActive: false } })).body).toMatchObject({ isActive: false, live: false });
    expect((await t.call('GET', '/notices', { token: admin.token })).body.map((x: any) => x.title)).not.toContain('Temp');
    expect((await t.call('DELETE', `/platform/notices/${n.id}`, { token: owner.token })).body).toEqual({ deleted: true });
    expect((await t.call('DELETE', `/platform/notices/${n.id}`, { token: owner.token })).status).toBe(404);
    expect((await t.call('POST', '/platform/notices', { token: owner.token, body: { title: 'bad', body: 'y', startsAt: '2026-12-02T00:00:00Z', endsAt: '2026-12-01T00:00:00Z' } })).status).toBe(400);
    expect(await t.db.auditLog.count({ where: { action: { startsWith: 'notice.' } } })).toBeGreaterThanOrEqual(6);
  });
});
