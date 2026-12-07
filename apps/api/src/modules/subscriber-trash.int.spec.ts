import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { purgeTrash } from '@app/radius';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('subscriber trash', () => {
  let t: TestApp;
  let tenant: { id: string };
  let admin: { id: string; token: string };
  let otherAdmin: { id: string; token: string };
  let plan: any;
  let n = 0;
  const key = () => `trash-key-${++n}-${Date.now()}`;

  beforeAll(async () => {
    t = await startTestApp('radius_api_subtrash_test');
    tenant = await t.tenant('subtrash');
    const other = await t.tenant('subtrash-other');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    otherAdmin = await t.user({ role: 'TENANT_ADMIN', tenantId: other.id });
    plan = await t.plan(admin.token, { code: 'TRS', price: '100', validitySeconds: 30 * 86_400 });
  }, 180_000);
  afterAll(() => t?.close());

  const make = async (token = admin.token, o: Record<string, unknown> = {}) =>
    (await t.call('POST', '/subscribers', { token, headers: { 'idempotency-key': key() }, body: { username: `tr${++n}${Date.now() % 100000}`, fullName: 'T', planId: plan.id, ...o } })).body;
  const reject = async (username: string) => (await t.db.radcheck.findFirst({ where: { username, attribute: 'Auth-Type' } }))?.value;
  const trash = async (token = admin.token) => (await t.call('GET', '/subscribers/trash', { token })).body;

  it('moves a deleted subscriber out of every live view but keeps the login closed and the name reserved', async () => {
    const { subscriber: s } = await make();
    expect(await reject(s.username)).toBeUndefined();
    expect((await t.call('DELETE', `/subscribers/${s.id}`, { token: admin.token })).status).toBe(200);
    expect(await reject(s.username)).toBe('Reject');
    expect((await t.call('GET', `/subscribers/${s.id}`, { token: admin.token })).status).toBe(404);
    expect((await t.call('POST', `/subscribers/${s.id}/renew`, { token: admin.token, headers: { 'idempotency-key': key() }, body: {} })).status).toBe(404);
    expect((await t.call('GET', `/subscribers?q=${s.username}`, { token: admin.token })).body.items).toHaveLength(0);
    const listed = (await trash()).items.find((x: any) => x.id === s.id);
    expect(listed).toMatchObject({ status: 'TRASHED', username: s.username });
    expect(new Date(listed.purgeAt).getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    const again = await t.call('POST', '/subscribers', { token: admin.token, headers: { 'idempotency-key': key() }, body: { username: s.username, fullName: 'Again', planId: plan.id } });
    expect(again.status).toBe(409);
    expect((await t.call('GET', '/subscribers/summary', { token: admin.token })).body.inTrash).toBeGreaterThanOrEqual(1);
  });

  it('restores as it was: active within its paid period, expired after it, disabled if an admin had locked it', async () => {
    const live = (await make()).subscriber;
    const lapsed = (await make()).subscriber;
    const locked = (await make()).subscriber;
    await t.db.subscriber.update({ where: { id: lapsed.id }, data: { expiresAt: new Date(Date.now() - 3_600_000), status: 'EXPIRED' } });
    await t.call('POST', `/subscribers/${locked.id}/disable`, { token: admin.token });
    for (const s of [live, lapsed, locked]) await t.call('DELETE', `/subscribers/${s.id}`, { token: admin.token });
    const res = await t.call('POST', '/subscribers/trash/restore', { token: admin.token, body: { ids: [live.id, lapsed.id, locked.id, '00000000-0000-4000-8000-000000000000'] } });
    expect(res.body).toMatchObject({ succeeded: 3, failed: 1 });
    const status = (id: string) => res.body.results.find((r: any) => r.id === id).status;
    expect([status(live.id), status(lapsed.id), status(locked.id)]).toEqual(['ACTIVE', 'EXPIRED', 'DISABLED']);
    expect(await reject(live.username)).toBeUndefined(); // open again
    expect(await reject(lapsed.username)).toBe('Reject');
    expect(await reject(locked.username)).toBe('Reject');
    const back = (await t.call('GET', `/subscribers/${live.id}`, { token: admin.token })).body;
    expect(back).toMatchObject({ status: 'ACTIVE', username: live.username });
    expect(back.trashedAt).toBeUndefined();
    expect((await trash()).items.map((x: any) => x.id)).not.toContain(live.id);
  });

  it('purges the named ones, or all, for good: the login goes, the ledger stays', async () => {
    const a = (await make()).subscriber;
    const b = (await make()).subscriber;
    await t.call('DELETE', `/subscribers/${a.id}`, { token: admin.token });
    await t.call('DELETE', `/subscribers/${b.id}`, { token: admin.token });
    expect((await t.call('POST', '/subscribers/trash/purge', { token: admin.token, body: {} })).status).toBe(400);
    const res = await t.call('POST', '/subscribers/trash/purge', { token: admin.token, body: { ids: [a.id] } });
    expect(res.body).toMatchObject({ succeeded: 1, failed: 0 });
    expect(await t.db.subscriber.count({ where: { id: a.id } })).toBe(0);
    expect(await t.db.radcheck.count({ where: { username: a.username } })).toBe(0);
    expect(await t.db.transaction.count({ where: { subscriberId: a.id } })).toBe(1);
    const live = (await make()).subscriber;
    await t.call('POST', '/subscribers/trash/purge', { token: admin.token, body: { all: true } });
    expect(await t.db.subscriber.count({ where: { id: b.id } })).toBe(0);
    expect((await t.call('GET', `/subscribers/${live.id}`, { token: admin.token })).status).toBe(200); // a live one is never touched
  });

  it('is the admin\'s, and each provider has its own', async () => {
    const r = await t.reseller({ tenantId: tenant.id, balance: '10000' });
    const { subscriber: s } = await make();
    await t.call('DELETE', `/subscribers/${s.id}`, { token: admin.token });
    for (const [m, p, body] of [['GET', '/subscribers/trash'], ['POST', '/subscribers/trash/restore', { ids: [s.id] }], ['POST', '/subscribers/trash/purge', { all: true }]] as const) {
      expect((await t.call(m, p, { token: r.token, body })).status).toBe(403);
    }
    expect((await trash(otherAdmin.token)).items).toHaveLength(0);
    const res = await t.call('POST', '/subscribers/trash/restore', { token: otherAdmin.token, body: { ids: [s.id] } });
    expect(res.body).toMatchObject({ succeeded: 0, failed: 1 });
    expect(res.body.results[0].code).toBe('NOT_FOUND');
  });

  it('empties itself after 30 days, and leaves younger ones and live ones alone', async () => {
    const old = (await make()).subscriber;
    const young = (await make()).subscriber;
    const live = (await make()).subscriber;
    await t.call('DELETE', `/subscribers/${old.id}`, { token: admin.token });
    await t.call('DELETE', `/subscribers/${young.id}`, { token: admin.token });
    await t.db.subscriber.update({ where: { id: old.id }, data: { trashedAt: new Date(Date.now() - 31 * 86_400_000) } });
    await t.db.subscriber.update({ where: { id: young.id }, data: { trashedAt: new Date(Date.now() - 29 * 86_400_000) } });
    expect((await purgeTrash(t.db as any)).deleted).toBe(1);
    expect(await t.db.subscriber.count({ where: { id: { in: [old.id, young.id, live.id] } } })).toBe(2);
    expect(await t.db.radcheck.count({ where: { username: old.username } })).toBe(0);
  });

  it('is not suspended, expired or renewed while in the trash', async () => {
    const { subscriber: s } = await make(admin.token, { autoRenew: true });
    await t.call('POST', `/subscribers/${s.id}/balance`, { token: admin.token, headers: { 'idempotency-key': key() }, body: { amount: '500' } });
    await t.call('DELETE', `/subscribers/${s.id}`, { token: admin.token });
    await t.db.subscriber.update({ where: { id: s.id }, data: { expiresAt: new Date(Date.now() - 60_000), balance: '-50', debtSince: new Date(Date.now() - 30 * 86_400_000) } });
    const { autoRenewSubscribers, suspendDebtors, expireSubscribers } = await import('@app/radius');
    await t.db.$executeRaw`UPDATE "Tenant" SET settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{subscribers}', '{"stopDebtors":{"enabled":true,"afterDays":3}}') WHERE id = ${tenant.id}::uuid`;
    await autoRenewSubscribers(t.db as any);
    await suspendDebtors(t.db as any);
    await expireSubscribers(t.db as any);
    expect((await t.db.subscriber.findUniqueOrThrow({ where: { id: s.id } })).status).toBe('TRASHED');
  });
});
