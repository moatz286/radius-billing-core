import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('staff roles: administrators who may do only part of the work', () => {
  let t: TestApp;
  let tenant: { id: string };
  let admin: { id: string; token: string };
  let owner: { token: string };
  let plan: any;
  let n = 0;
  const PASSWORD = 'a-long-staff-password-1';

  beforeAll(async () => {
    t = await startTestApp('radius_api_staffroles_test');
    tenant = await t.tenant('staffroles');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    owner = await t.user({ role: 'SUPER_ADMIN' });
    plan = await t.plan(admin.token, { code: 'SR1', price: '1000', validitySeconds: 30 * 86_400 });
  }, 180_000);
  afterAll(() => t?.close());

  const role = (body: Record<string, unknown>, token = owner.token) => t.call('POST', '/staff-roles', { token, body: { tenantId: tenant.id, name: `Role ${++n}`, permissions: [], ...body } });
  /** An administrator limited by a role, signed in. */
  const staff = async (roleId: string | null) => {
    const email = `staff${++n}-${Date.now()}@example.com`;
    const made = await t.call('POST', '/users', { token: owner.token, body: { tenantId: tenant.id, email, password: PASSWORD, ...(roleId && { staffRoleId: roleId }) } });
    expect(made.status).toBe(201);
    const login = await t.call('POST', '/auth/login', { body: { email, password: PASSWORD } });
    expect(login.status).toBe(200);
    return { id: made.body.id as string, email, token: login.body.accessToken as string };
  };
  const sub = async (token = admin.token) =>
    (await t.call('POST', '/subscribers', { token, headers: { 'idempotency-key': `sr-${++n}-${Date.now()}` }, body: { username: `sr${++n}${Date.now() % 100000}`, fullName: 'S', planId: plan.id } })).body;

  it('lists what a role can be given, and keeps its roles in order', async () => {
    const catalog = await t.call('GET', '/staff-roles/permissions', { token: admin.token });
    expect(catalog.body.map((p: any) => p.key)).toEqual(expect.arrayContaining(['subscribers.refund', 'plans.manage', 'payments.review', 'wallet.adjust']));
    expect(catalog.body.every((p: any) => p.description.length > 10)).toBe(true);
    const made = await role({ name: 'Cashier lead', description: 'Refunds and plans', permissions: ['plans.manage', 'subscribers.refund', 'plans.manage'] });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ name: 'Cashier lead', permissions: ['plans.manage', 'subscribers.refund'], users: 0 }); // sorted, no duplicates
    expect((await role({ name: 'Cashier lead' })).status).toBe(409);
    expect((await role({ permissions: ['everything'] })).status).toBe(400);
    const patched = await t.call('PATCH', `/staff-roles/${made.body.id}`, { token: owner.token, body: { permissions: ['plans.manage'], description: null } });
    expect(patched.body).toMatchObject({ permissions: ['plans.manage'], description: null });
    expect((await t.call('GET', '/staff-roles', { token: admin.token })).body.map((r: any) => r.name)).toContain('Cashier lead');
    expect((await t.call('PATCH', `/staff-roles/${made.body.id}`, { token: owner.token, body: {} })).status).toBe(400);
  });

  it('limits an administrator to what the role names, everything else being refused', async () => {
    const r = (await role({ permissions: ['plans.manage', 'subscribers.refund'] })).body;
    const s = await staff(r.id);
    expect((await t.call('GET', '/auth/me', { token: s.token })).body).toMatchObject({ role: 'TENANT_ADMIN', permissions: ['plans.manage', 'subscribers.refund'] });
    expect((await t.call('GET', '/auth/me', { token: admin.token })).body.permissions).toBeNull();

    // What it names works.
    expect((await t.call('POST', '/plans', { token: s.token, body: { code: `SRP${++n}`, name: 'P', price: '10', validitySeconds: 86_400, downKbps: 1024, upKbps: 512 } })).status).toBe(201);
    const made = await sub();
    const renewed = await t.call('POST', `/subscribers/${made.subscriber.id}/renew`, { token: admin.token, headers: { 'idempotency-key': `sr-key-${++n}-${Date.now()}` }, body: {} });
    expect((await t.call('POST', `/subscribers/${made.subscriber.id}/charges/${renewed.body.transactionId}/refund`, { token: s.token })).status).toBe(201);

    // What it does not name does not, whatever the route.
    const other = await sub();
    const id = other.subscriber.id;
    for (const [method, path, body] of [
      ['POST', `/subscribers/${id}/disable`, {}],
      ['POST', `/subscribers/${id}/usage`, { usedMiB: 5 }],
      ['DELETE', `/subscribers/${id}`, undefined],
      ['GET', '/subscribers/trash', undefined],
      ['POST', '/subscribers/import', { csv: 'username,name\nx,y\n' }],
      ['GET', '/nas', undefined],
      ['GET', '/payments/receipts', undefined],
      ['GET', '/reports/summary', undefined],
      ['POST', '/resellers', { name: 'R' }],
      ['GET', '/settings/subscribers', undefined],
    ] as const) {
      const res = await t.call(method, path, { token: s.token, ...(body && { body }), headers: { 'idempotency-key': `sr-key-${++n}-${Date.now()}` } });
      expect([method, path, res.status]).toEqual([method, path, 403]);
    }
    // Users and roles are never delegated.
    expect((await t.call('GET', '/users', { token: s.token })).status).toBe(403);
    expect((await t.call('POST', '/staff-roles', { token: s.token, body: { name: 'Mine', permissions: ['plans.manage'] } })).status).toBe(403);
    expect((await t.call('PATCH', `/users/${s.id}`, { token: s.token, body: { staffRoleId: null } })).status).toBe(403);
  });

  it('still lets them do what every signed-in seller does, and an administrator without a role does everything', async () => {
    const s = await staff((await role({ permissions: [] })).id ?? '');
    const created = await sub(s.token);
    expect(created.subscriber.username).toBeTruthy();
    expect((await t.call('POST', `/subscribers/${created.subscriber.id}/renew`, { token: s.token, headers: { 'idempotency-key': `sr-key-${++n}-${Date.now()}` }, body: {} })).status).toBe(201);
    const open = await staff(null);
    expect((await t.call('GET', '/users', { token: open.token })).status).toBe(200);
    expect((await t.call('POST', `/subscribers/${created.subscriber.id}/disable`, { token: open.token, body: {} })).status).toBe(201);
  });

  it('applies an edit to the role on the next request, and a role that is gone grants nothing', async () => {
    const r = (await role({ permissions: [] })).body;
    const s = await staff(r.id);
    const target = (await sub()).subscriber;
    const disable = () => t.call('POST', `/subscribers/${target.id}/disable`, { token: s.token, body: {} });
    expect((await disable()).status).toBe(403);
    await t.call('PATCH', `/staff-roles/${r.id}`, { token: owner.token, body: { permissions: ['subscribers.suspend'] } });
    expect((await disable()).status).toBe(201);
    await t.call('PATCH', `/staff-roles/${r.id}`, { token: owner.token, body: { permissions: [] } });
    expect((await t.call('POST', `/subscribers/${target.id}/enable`, { token: s.token, body: {} })).status).toBe(403);
    await t.db.staffRole.delete({ where: { id: r.id } }); // removed behind the API's back
    expect((await t.call('GET', '/auth/me', { token: s.token })).body.permissions).toEqual([]);
  });

  it('holds back the admin-only parts of routes every seller can reach', async () => {
    const plain = (await role({ permissions: [] })).body;
    const s = await staff(plain.id);
    const target = (await sub()).subscriber;
    const plan2 = await t.plan(admin.token, { code: `SRX${++n}`, price: '10', validitySeconds: 86_400 });
    expect((await t.call('PATCH', `/subscribers/${target.id}`, { token: s.token, body: { planId: plan2.id } })).status).toBe(403);
    expect((await t.call('PATCH', `/subscribers/${target.id}`, { token: s.token, body: { fullName: 'Renamed' } })).status).toBe(200); // ordinary edits are open
    expect((await t.call('POST', '/subscribers/bulk', { token: s.token, body: { action: 'disable', ids: [target.id] } })).status).toBe(403);
    expect((await t.call('POST', '/subscribers/bulk', { token: s.token, body: { action: 'delete', ids: [target.id] } })).status).toBe(403);
    await t.call('PATCH', `/staff-roles/${plain.id}`, { token: owner.token, body: { permissions: ['subscribers.adjust'] } });
    expect((await t.call('PATCH', `/subscribers/${target.id}`, { token: s.token, body: { planId: plan2.id } })).status).toBe(200);
  });

  it('keeps assignment safe: own provider\'s roles only, administrators only, never one\'s own, no deleting a role in use', async () => {
    const r = (await role({ permissions: ['plans.manage'] })).body;
    const otherTenant = await t.tenant('staffroles-other');
    const otherAdmin = await t.user({ role: 'TENANT_ADMIN', tenantId: otherTenant.id });
    const foreign = (await role({ name: 'Theirs', permissions: [], tenantId: otherTenant.id })).body;
    const email = `x${++n}@example.com`;
    expect((await t.call('POST', '/users', { token: owner.token, body: { tenantId: tenant.id, email, password: PASSWORD, staffRoleId: foreign.id } })).status).toBe(404);
    const s = await staff(r.id);
    expect((await t.call('GET', '/staff-roles', { token: admin.token })).body.find((x: any) => x.id === r.id).users).toBe(1);
    const inUse = await t.call('DELETE', `/staff-roles/${r.id}`, { token: owner.token });
    expect(inUse.status).toBe(409);
    expect(inUse.body.code).toBe('STAFF_ROLE_IN_USE');
    expect((await t.call('PATCH', `/users/${admin.id}`, { token: admin.token, body: { staffRoleId: r.id } })).status).toBe(403); // not your own
    const reseller = await t.reseller({ tenantId: tenant.id });
    expect((await t.call('PATCH', `/users/${reseller.userId}`, { token: owner.token, body: { staffRoleId: r.id } })).status).toBe(400);
    expect((await t.call('PATCH', `/users/${s.id}`, { token: owner.token, body: { staffRoleId: foreign.id } })).status).toBe(404);
    expect((await t.call('PATCH', `/users/${s.id}`, { token: owner.token, body: { staffRoleId: null } })).body.staffRoleId).toBeNull();
    expect((await t.call('GET', '/auth/me', { token: s.token })).body.permissions).toBeNull(); // no role: everything again
    expect((await t.call('DELETE', `/staff-roles/${r.id}`, { token: owner.token })).status).toBe(204);
    expect((await t.call('GET', '/staff-roles', { token: otherAdmin.token })).body.map((x: any) => x.name)).toEqual(['Theirs']); // each provider sees its own
  });
});
