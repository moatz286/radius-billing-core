import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('the platform owner working as a provider', () => {
  let t: TestApp;
  let tenant: { id: string };
  let other: { id: string };
  let admin: { id: string; token: string };
  let owner: { id: string; token: string };
  let otherOwner: { id: string; token: string };
  let otherOwnerId: string;
  let reseller: { token: string };
  let plan: any;
  const as = (token: string, method: string, path: string, body?: unknown) => t.call(method, path, { token, body });
  const start = (token: string, tenantId: string, body: Record<string, unknown> = {}) => as(token, 'POST', `/tenants/${tenantId}/impersonate`, { reason: 'Customer reported a problem', ...body });

  beforeAll(async () => {
    t = await startTestApp('radius_api_impersonation_test');
    tenant = await t.tenant('imp-a');
    other = await t.tenant('imp-b');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    owner = await t.user({ role: 'SUPER_ADMIN' });
    otherOwner = await t.user({ role: 'SUPER_ADMIN' });
    otherOwnerId = otherOwner.id;
    reseller = await t.reseller({ tenantId: tenant.id, balance: '1000' });
    plan = await t.plan(admin.token, { code: 'IMP', price: '1000', validitySeconds: 86_400 });
  }, 180_000);
  afterAll(() => t?.close());

  it('opens a read-only session as the provider\'s administrator: it can look, not change', async () => {
    const r = await start(owner.token, tenant.id);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ readOnly: true, expiresIn: 1800, user: { id: admin.id, role: 'TENANT_ADMIN', tenantId: tenant.id, impersonatedBy: owner.id, readOnly: true } });
    const token = r.body.accessToken;
    const me = await as(token, 'GET', '/auth/me');
    expect(me.body).toMatchObject({ id: admin.id, impersonatedBy: owner.id, readOnly: true });
    expect((await as(token, 'GET', '/plans')).status).toBe(200);
    const write = await as(token, 'POST', '/expenses', { category: 'Rent', amount: '10' });
    expect(write.status).toBe(403);
    expect(write.body.code).toBe('IMPERSONATION_READ_ONLY');
    expect((await as(token, 'PATCH', `/plans/${plan.id}`, { name: 'Hacked' })).status).toBe(403);
    expect(await t.db.expense.count({ where: { tenantId: tenant.id } })).toBe(0);
    const audit = await t.db.auditLog.findFirstOrThrow({ where: { tenantId: tenant.id, action: 'impersonation.start' } });
    expect(audit).toMatchObject({ actor: owner.id, entityId: admin.id, meta: { reason: 'Customer reported a problem', readOnly: true } });
  });

  it('with changes allowed: writes work and are recorded as the owner\'s, but passwords, users and roles stay closed', async () => {
    const token = (await start(owner.token, tenant.id, { allowChanges: true })).body.accessToken;
    const made = await as(token, 'POST', '/expenses', { category: 'Rent', amount: '10' });
    expect(made.status).toBe(201);
    await new Promise((r) => setTimeout(r, 100));
    expect(await t.db.auditLog.count({ where: { tenantId: tenant.id, actor: owner.id, action: 'impersonation.action' } })).toBeGreaterThanOrEqual(1);
    for (const [method, path, body] of [['POST', '/auth/change-password', { currentPassword: 'x', newPassword: 'newpass123' }], ['POST', '/users', { email: 'a@b.test' }], ['POST', '/staff-roles', { name: 'x', permissions: [] }]] as const) {
      const res = await as(token, method, path, body);
      expect(res.status, path).toBe(403);
      // Routes only the owner may call are already refused by their own check; the rest by this one.
      if (path === '/auth/change-password') expect(res.body.code, path).toBe('IMPERSONATION_BLOCKED');
    }
  });

  it('can work as a chosen staff member or reseller, but never as another provider\'s user or a super admin', async () => {
    const asReseller = await start(owner.token, tenant.id, { userId: (await t.db.user.findFirstOrThrow({ where: { role: 'RESELLER', tenantId: tenant.id } })).id });
    expect(asReseller.body.user.role).toBe('RESELLER');
    const foreign = await t.db.user.findFirstOrThrow({ where: { tenantId: other.id } }).catch(() => null);
    if (foreign) expect((await start(owner.token, tenant.id, { userId: foreign.id })).status).toBe(404);
    expect((await start(owner.token, tenant.id, { userId: owner.id })).status).toBe(404);
  });

  it('is for the owner of that provider only, needs a reason, and cannot be chained', async () => {
    expect((await start(admin.token, tenant.id)).status).toBe(403);
    expect((await start(reseller.token, tenant.id)).status).toBe(403);
    expect((await start(owner.token, tenant.id, { reason: 'hi' })).status).toBe(400);
    expect((await start(owner.token, '00000000-0000-4000-8000-000000000000')).status).toBe(404);
    const token = (await start(owner.token, tenant.id)).body.accessToken;
    expect((await start(token, tenant.id)).status).toBe(403);
  });

  it('cannot reach a provider that belongs to another owner', async () => {
    const mine = await t.db.tenant.create({ data: { slug: 'imp-mine', name: 'Mine', createdById: owner.id } });
    const theirs = await t.db.tenant.create({ data: { slug: 'imp-theirs', name: 'Theirs', createdById: otherOwnerId } });
    await t.user({ role: 'TENANT_ADMIN', tenantId: mine.id });
    await t.user({ role: 'TENANT_ADMIN', tenantId: theirs.id });
    expect((await start(owner.token, mine.id)).status).toBe(200);
    expect((await start(owner.token, theirs.id)).status).toBe(404);
    expect((await start(otherOwner.token, mine.id)).status).toBe(404);
    expect((await start(otherOwner.token, theirs.id)).status).toBe(200);
    // A token minted before the provider moved to another owner stops working at once.
    const token = (await start(owner.token, mine.id)).body.accessToken;
    expect((await as(token, 'GET', '/auth/me')).status).toBe(200);
    await t.db.tenant.update({ where: { id: mine.id }, data: { createdById: otherOwnerId } });
    expect((await as(token, 'GET', '/auth/me')).status).toBe(401);
  });

  it('ends at sign-out, and stops when the owner is deactivated', async () => {
    const a = (await start(owner.token, tenant.id)).body.accessToken;
    expect((await as(a, 'POST', '/auth/logout')).status).toBe(200);
    expect((await as(a, 'GET', '/auth/me')).status).toBe(401);
    expect(await t.db.auditLog.count({ where: { tenantId: tenant.id, actor: owner.id, action: 'impersonation.end' } })).toBe(1);
    const b = (await start(owner.token, tenant.id)).body.accessToken;
    await t.db.user.update({ where: { id: owner.id }, data: { isActive: false } });
    expect((await as(b, 'GET', '/auth/me')).status).toBe(401);
    await t.db.user.update({ where: { id: owner.id }, data: { isActive: true } });
  });
});
