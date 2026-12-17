import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('subscriber groups', () => {
  let t: TestApp;
  let tenant: { id: string };
  let other: { id: string };
  let admin: { id: string; token: string };
  let owner: { token: string };
  let otherAdmin: { id: string; token: string };
  let plan: any;
  let n = 0;
  const key = () => `grp-key-${++n}-${Date.now()}`;

  beforeAll(async () => {
    t = await startTestApp('radius_api_subgroups_test');
    tenant = await t.tenant('subgroups');
    other = await t.tenant('subgroups-other');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    owner = await t.user({ role: 'SUPER_ADMIN' });
    otherAdmin = await t.user({ role: 'TENANT_ADMIN', tenantId: other.id });
    plan = await t.plan(admin.token, { code: 'GRP', price: '100' });
  }, 180_000);
  afterAll(() => t?.close());

  const group = async (name: string, tenantId = tenant.id) => (await t.call('POST', '/subscriber-groups', { token: owner.token, body: { tenantId, name } })).body;
  const make = async (token: string, o: Record<string, unknown> = {}) =>
    (await t.call('POST', '/subscribers', { token, headers: { 'idempotency-key': key() }, body: { username: `g${++n}${Date.now() % 100000}`, fullName: 'G', planId: plan.id, ...o } })).body.subscriber;

  it('creates, lists with head counts, renames and rejects a duplicate name', async () => {
    const g = await group('North tower');
    expect(g).toMatchObject({ name: 'North tower', subscribers: 0 });
    expect((await t.call('POST', '/subscriber-groups', { token: owner.token, body: { tenantId: tenant.id, name: 'North tower' } })).status).toBe(409);
    await make(admin.token, { groupId: g.id });
    const list = (await t.call('GET', '/subscriber-groups', { token: admin.token })).body;
    expect(list.find((x: any) => x.id === g.id)).toMatchObject({ subscribers: 1 });
    const renamed = await t.call('PATCH', `/subscriber-groups/${g.id}`, { token: owner.token, body: { name: 'North', notes: 'roof 4' } });
    expect(renamed.body).toMatchObject({ name: 'North', notes: 'roof 4', subscribers: 1 });
  });

  it('puts subscribers in a group on create, PATCH and bulk; filters by group; shows the name', async () => {
    const g = await group('Bulk group');
    const a = await make(admin.token, { groupId: g.id });
    expect(a).toMatchObject({ groupId: g.id, groupName: 'Bulk group' });
    const b = await make(admin.token);
    expect(b.groupId).toBeNull();
    expect((await t.call('PATCH', `/subscribers/${b.id}`, { token: admin.token, body: { groupId: g.id } })).body.groupName).toBe('Bulk group');
    const c = await make(admin.token);
    const ungrouped = (await t.call('GET', `/subscribers?ungrouped=true&q=${c.username}`, { token: admin.token })).body.items;
    expect(ungrouped).toHaveLength(1);
    const res = await t.call('POST', '/subscribers/bulk', { token: admin.token, body: { action: 'assignGroup', groupId: g.id, ids: [c.id] } });
    expect(res.body).toMatchObject({ succeeded: 1, failed: 0 });
    const inGroup = (await t.call('GET', `/subscribers?groupId=${g.id}`, { token: admin.token })).body.items;
    const byId = (x: string, y: string) => x.localeCompare(y);
    expect(inGroup.map((s: any) => s.id).sort(byId)).toEqual([a.id, b.id, c.id].sort(byId));
    await t.call('POST', '/subscribers/bulk', { token: admin.token, body: { action: 'assignGroup', groupId: null, ids: [a.id] } });
    expect((await t.call('GET', `/subscribers/${a.id}`, { token: admin.token })).body.groupId).toBeNull();
    expect((await t.call('POST', '/subscribers/bulk', { token: admin.token, body: { action: 'assignGroup', ids: [a.id] } })).status).toBe(400);
  });

  it('keeps tenants apart: another provider\'s group is not found, not listed, not editable', async () => {
    const mine = await group('Private');
    expect((await t.call('GET', '/subscriber-groups', { token: otherAdmin.token })).body.map((g: any) => g.id)).not.toContain(mine.id);
    expect((await t.call('PATCH', `/subscriber-groups/${mine.id}`, { token: otherAdmin.token, body: { name: 'x' } })).status).toBe(403);
    expect((await t.call('DELETE', `/subscriber-groups/${mine.id}`, { token: otherAdmin.token })).status).toBe(403);
    const res = await t.call('POST', '/subscribers', { token: otherAdmin.token, headers: { 'idempotency-key': key() }, body: { username: `x${++n}${Date.now() % 100000}`, fullName: 'X', planId: (await t.plan(otherAdmin.token)).id, groupId: mine.id } });
    expect(res.status).toBe(404);
  });

  it('lets a seller read groups (counting their own customers) and group their own customers, but not manage groups', async () => {
    const r = await t.reseller({ tenantId: tenant.id, balance: '100000' });
    const g = await group('Seller group');
    expect((await t.call('POST', '/subscriber-groups', { token: r.token, body: { name: 'mine' } })).status).toBe(403);
    await make(admin.token, { groupId: g.id });
    const s = await make(r.token, { groupId: g.id });
    const seen = (await t.call('GET', '/subscriber-groups', { token: r.token })).body.find((x: any) => x.id === g.id);
    expect(seen.subscribers).toBe(1);
    expect(s.groupName).toBe('Seller group');
    expect((await t.call('PATCH', `/subscriber-groups/${g.id}`, { token: r.token, body: { name: 'z' } })).status).toBe(403);
  });

  it('deleting a group releases its subscribers', async () => {
    const g = await group('Doomed');
    const s = await make(admin.token, { groupId: g.id });
    const res = await t.call('DELETE', `/subscriber-groups/${g.id}`, { token: owner.token });
    expect(res.body).toEqual({ deleted: true, released: 1 });
    expect((await t.call('GET', `/subscribers/${s.id}`, { token: admin.token })).body).toMatchObject({ groupId: null, groupName: null });
  });
});
