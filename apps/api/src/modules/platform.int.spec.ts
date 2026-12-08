import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('platform overview', () => {
  let t: TestApp;
  let owner: { token: string };
  let rival: { token: string };
  let admin: { token: string };

  beforeAll(async () => {
    t = await startTestApp('radius_api_platform_test');
    owner = await t.user({ role: 'SUPER_ADMIN' });
    rival = await t.user({ role: 'SUPER_ADMIN' });
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: (await t.tenant('platform-own-admin')).id });
    const mk = (who: { token: string }, slug: string) =>
      t.call('POST', '/tenants', { token: who.token, body: { slug, name: slug, currency: 'SDG', admin: { email: `${slug}@example.com`, password: 'a-long-password-1' } } });
    await mk(owner, 'owner-isp');
    await mk(rival, 'rival-isp');
  }, 180_000);
  afterAll(() => t?.close());

  it('is for a super admin only', async () => {
    expect((await t.call('GET', '/platform/overview', { token: admin.token })).status).toBe(403);
    expect((await t.call('GET', '/platform/overview')).status).toBe(401);
  });

  it('reports the system and lists only the providers this super admin may act on', async () => {
    const res = await t.call('GET', '/platform/overview', { token: owner.token });
    expect(res.status).toBe(200);
    expect(res.body.health.database.status).toBe('up');
    expect(['up', 'down', 'not-configured']).toContain(res.body.health.redis.status);
    expect(res.body.health.backlog).toMatchObject({ commandsPending: 0, messagesPending: 0, receiptsPending: 0 });
    const slugs = res.body.providers.map((p: { slug: string }) => p.slug);
    expect(slugs).toContain('owner-isp');
    expect(slugs).not.toContain('rival-isp');
    expect(res.body.totals.providers).toBe(res.body.providers.length);
    expect(res.body.providers.find((p: { slug: string }) => p.slug === 'owner-isp')).toMatchObject({ status: 'ACTIVE', owing: '0.00', subscribers: { used: 0 }, devices: { total: 0 } });
  });
});
