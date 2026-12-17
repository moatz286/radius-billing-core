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

  describe('self-service sign-up', () => {
    const reg = (body: Record<string, unknown> = {}) =>
      t.call('POST', '/signup', { body: { companyName: 'Blue Net', contactName: 'Omar', email: `omar${++n}@example.com`, phone: '+249911111111', password: 'a-long-password-1', tier: 'P100', ...body } });

    it('creates the provider, its administrator and the package limits at once', async () => {
      const email = `owner${++n}@example.com`;
      const res = await reg({ email, desiredSlug: 'blue-net' });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ slug: 'blue-net', email });
      const login = await t.call('POST', '/auth/login', { body: { email, password: 'a-long-password-1' } });
      expect(login.status).toBe(200);
      const me = await t.call('GET', '/limits', { token: login.body.accessToken });
      expect(me.body.limits).toEqual({ subscribers: 110, servers: 1, cardsPerMonth: 5500 });
      expect((await t.call('GET', '/portal/blue-net')).status).toBe(200);
      const list = (await t.call('GET', '/signup-requests?status=APPROVED', { token: superAdmin.token })).body;
      expect(list.some((r: any) => r.email === email)).toBe(true);
    });

    it('gives a free address when none is asked for, and refuses a taken address, a used email and a weak password', async () => {
      const a = await reg({ companyName: 'Same Name' });
      const b = await reg({ companyName: 'Same Name' });
      expect([a.status, b.status]).toEqual([201, 201]);
      expect(a.body.slug).not.toBe(b.body.slug);
      expect((await reg({ desiredSlug: 'blue-net' })).status).toBe(409);
      const email = `dup${++n}@example.com`;
      expect((await reg({ email })).status).toBe(201);
      expect((await reg({ email })).status).toBe(409);
      expect((await reg({ password: 'short' })).status).toBe(400);
      expect((await reg({ tier: 'NOPE' })).status).toBe(400);
    });

    it('creates nothing for a bot', async () => {
      const before = await t.db.tenant.count();
      expect((await reg({ website: 'http://spam' })).status).toBe(201);
      expect(await t.db.tenant.count()).toBe(before);
    });
  });

  describe('whose providers a super admin sees', () => {
    it('shows each super admin the providers they created and those that signed up alone (the main owner\'s only), and no one else\'s', async () => {
      const other = await t.user({ role: 'SUPER_ADMIN' });
      const mk = (who: { token: string }, slug: string) =>
        t.call('POST', '/tenants', { token: who.token, body: { slug, name: slug, currency: 'SDG', admin: { email: `${slug}@example.com`, password: 'a-long-password-1' } } });
      const mine = (await mk(superAdmin, 'owned-by-first')).body;
      const theirs = (await mk(other, 'owned-by-second')).body;
      const alone = (await t.call('POST', '/signup', { body: { companyName: 'Alone Net', contactName: 'Omar', email: `alone${++n}@example.com`, phone: '+249911111111', password: 'a-long-password-1', tier: 'P100', desiredSlug: 'alone-net' } })).body;
      const ids = async (who: { token: string }) => (await t.call('GET', '/tenants', { token: who.token })).body.map((x: { slug: string }) => x.slug);
      const first = await ids(superAdmin);
      expect(first).toContain('owned-by-first');
      expect(first).toContain(alone.slug);
      expect(first).not.toContain('owned-by-second');
      expect(await ids(other)).not.toContain('owned-by-first');
      expect(await ids(other)).not.toContain(alone.slug); // a self sign-up is the main (first) super admin's alone
      expect((await t.call('GET', `/tenants/${theirs.id}`, { token: superAdmin.token })).status).toBe(404);
      expect((await t.call('PATCH', `/tenants/${theirs.id}`, { token: superAdmin.token, body: { name: 'Mine now' } })).status).toBe(404);
      expect((await t.call('GET', `/tenants/${mine.id}`, { token: superAdmin.token })).status).toBe(200);
    });

    it('moves a provider to another platform owner, only on the current owner\'s say', async () => {
      const from = await t.user({ role: 'SUPER_ADMIN' });
      const to = await t.user({ role: 'SUPER_ADMIN' });
      const made = (await t.call('POST', '/tenants', { token: from.token, body: { slug: 'moving-net', name: 'Moving', currency: 'SDG', admin: { email: 'moving@example.com', password: 'a-long-password-1' } } })).body;
      expect(made.ownerId).toBeTruthy();
      expect((await t.call('GET', '/tenants/owners', { token: from.token })).body.map((o: { id: string }) => o.id)).toEqual(expect.arrayContaining([from.id, to.id]));
      expect((await t.call('PATCH', `/tenants/${made.id}`, { token: to.token, body: { ownerId: to.id } })).status).toBe(404); // not theirs yet
      const notOwner = await t.call('PATCH', `/tenants/${made.id}`, { token: from.token, body: { ownerId: made.id } }); // an id that is no platform owner
      expect(notOwner.status).toBe(404);
      expect(notOwner.body.code).toBe('OWNER_NOT_FOUND');
      const moved = await t.call('PATCH', `/tenants/${made.id}`, { token: from.token, body: { ownerId: to.id } });
      expect(moved.status).toBe(200);
      expect((await t.call('GET', `/tenants/${made.id}`, { token: from.token })).status).toBe(404);
      expect((await t.call('GET', `/tenants/${made.id}`, { token: to.token })).status).toBe(200);
    });

    it('deletes a provider that was never used, with its administrator, and refuses one that has vouchers', async () => {
      const root = await t.user({ role: 'SUPER_ADMIN' });
      const mk = (slug: string) => t.call('POST', '/tenants', { token: root.token, body: { slug, name: slug, currency: 'SDG', admin: { email: `${slug}@example.com`, password: 'a-long-password-1' } } });
      const empty = (await mk('never-used')).body;
      await t.call('PUT', `/tenants/${empty.id}/billing`, { token: root.token, body: { tier: 'P100' } });
      expect((await t.call('DELETE', `/tenants/${empty.id}`, { token: root.token })).status).toBe(200);
      expect((await t.call('GET', `/tenants/${empty.id}`, { token: root.token })).status).toBe(404);
      expect((await t.call('POST', '/auth/login', { body: { email: 'never-used@example.com', password: 'a-long-password-1' } })).status).toBe(401);
      expect(await t.db.providerInvoice.count({ where: { tenantId: empty.id } })).toBe(0);
      expect(await t.db.auditLog.count({ where: { action: 'tenant.delete', entityId: empty.id } })).toBe(1);

      const busy = (await mk('in-use')).body;
      const admin = (await t.call('POST', '/auth/login', { body: { email: 'in-use@example.com', password: 'a-long-password-1' } })).body;
      const plan = await t.plan(admin.accessToken, { code: 'DAY' });
      expect((await t.call('POST', '/voucher-batches', { token: admin.accessToken, body: { planId: plan.id, quantity: 2 } })).status).toBe(201);
      const refused = await t.call('DELETE', `/tenants/${busy.id}`, { token: root.token });
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('TENANT_NOT_EMPTY');
      expect((await t.call('GET', `/tenants/${busy.id}`, { token: root.token })).status).toBe(200);
      const other = await t.user({ role: 'SUPER_ADMIN' });
      expect((await t.call('DELETE', `/tenants/${busy.id}`, { token: other.token })).status).toBe(404);
    });

    it('keeps one super admin out of another one\'s provider on every kind of endpoint', async () => {
      const mine = await t.user({ role: 'SUPER_ADMIN' });
      const rival = await t.user({ role: 'SUPER_ADMIN' });
      const made = (await t.call('POST', '/tenants', { token: rival.token, body: { slug: 'rivals-net', name: 'Rivals', currency: 'SDG', admin: { email: 'rival-admin@example.com', password: 'a-long-password-1' } } })).body;
      const asMine = (path: string) => t.call('GET', `${path}${path.includes('?') ? '&' : '?'}tenantId=${made.id}`, { token: mine.token });
      for (const path of ['/plans', '/subscribers', '/vouchers', '/nas', '/resellers', '/payments/receipts', '/outlets', '/billing']) {
        const res = await asMine(path);
        expect([403, 404], `${path} answered ${res.status}`).toContain(res.status);
      }
      expect((await t.call('PUT', `/tenants/${made.id}/limits`, { token: mine.token, body: { subscribers: 5, servers: 1, cardsPerMonth: 10 } })).status).toBe(403);
      expect((await t.call('PUT', `/tenants/${made.id}/billing`, { token: mine.token, body: { tier: 'P100' } })).status).toBe(403);
      const invoices = (await t.call('GET', '/provider-invoices', { token: mine.token })).body;
      expect(invoices.every((x: { tenantId: string }) => x.tenantId !== made.id)).toBe(true);
      // the owner reaches it
      expect((await asMine('/plans')).status).toBe(403);
      expect((await t.call('GET', `/plans?tenantId=${made.id}`, { token: rival.token })).status).toBe(200);
    });

    it('says the email is taken, by code, when a provider signs up with an email that is in use', async () => {
      const email = `taken${++n}@example.com`;
      const body = { companyName: 'Dup Net', contactName: 'Omar', email, phone: '+249911111111', password: 'a-long-password-1', tier: 'P100' };
      expect((await t.call('POST', '/signup', { body })).status).toBe(201);
      const again = await t.call('POST', '/signup', { body });
      expect(again.status).toBe(409);
      expect(again.body.code).toBe('EMAIL_TAKEN');
    });
  });
});
