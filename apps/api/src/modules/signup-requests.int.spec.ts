import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('provider sign-up requests', () => {
  let t: TestApp;
  let superAdmin: { token: string };
  let admin: { token: string };
  let n = 0;
  const send = (body: Record<string, unknown> = {}) =>
    t.call('POST', '/signup-requests', { body: { companyName: 'Net Co', contactName: 'Sara', email: `sara${++n}@example.com`, phone: '+249912345678', ...body } });

  beforeAll(async () => {
    t = await startTestApp('radius_api_signup_test');
    const tenant = await t.tenant('signup');
    superAdmin = await t.user({ role: 'SUPER_ADMIN' });
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
  }, 180_000);
  afterAll(() => t?.close());

  it('takes a request from anyone and lists it for a super admin only', async () => {
    const res = await send({ tier: 'T100', desiredSlug: 'netco', message: 'Hello' });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ received: true });
    const list = await t.call('GET', '/signup-requests', { token: superAdmin.token });
    expect(list.body[0]).toMatchObject({ companyName: 'Net Co', status: 'NEW', tier: 'T100', desiredSlug: 'netco' });
    expect((await t.call('GET', '/signup-requests', { token: admin.token })).status).toBe(403);
    expect((await t.call('GET', '/signup-requests')).status).toBe(401);
  });

  it('checks the fields and ignores a bot', async () => {
    expect((await send({ email: 'nope' })).status).toBe(400);
    expect((await send({ phone: 'abc' })).status).toBe(400);
    const before = (await t.call('GET', '/signup-requests', { token: superAdmin.token })).body.length;
    expect((await send({ website: 'http://spam' })).status).toBe(201);
    expect((await t.call('GET', '/signup-requests', { token: superAdmin.token })).body.length).toBe(before);
  });

  it('limits one email to three requests a day', async () => {
    const email = 'repeat@example.com';
    for (let i = 0; i < 3; i++) expect((await send({ email })).status).toBe(201);
    expect((await send({ email })).status).toBe(429);
  });

  it('lets a super admin follow a request up', async () => {
    await send({ email: 'follow@example.com' });
    const id = (await t.call('GET', '/signup-requests?status=NEW', { token: superAdmin.token })).body.find((r: any) => r.email === 'follow@example.com').id;
    const up = await t.call('PATCH', `/signup-requests/${id}`, { token: superAdmin.token, body: { status: 'CONTACTED', note: 'Called' } });
    expect(up.body).toMatchObject({ status: 'CONTACTED', note: 'Called' });
    expect((await t.call('GET', '/signup-requests?status=NEW', { token: superAdmin.token })).body.map((r: any) => r.id)).not.toContain(id);
    expect((await t.call('PATCH', `/signup-requests/${id}`, { token: admin.token, body: { status: 'APPROVED' } })).status).toBe(403);
  });
});
