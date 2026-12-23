import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('login attempts log', () => {
  let t: TestApp;
  let tenantA: { id: string };
  let tenantB: { id: string };
  let adminA: { token: string };
  let adminB: { token: string };
  let root: { token: string };
  let plan: any;
  let n = 0;

  beforeAll(async () => {
    t = await startTestApp('radius_api_logs_test');
    tenantA = await t.tenant('logs-a');
    tenantB = await t.tenant('logs-b');
    adminA = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantA.id });
    adminB = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantB.id });
    root = await t.user({ role: 'SUPER_ADMIN' });
    plan = await t.plan(adminA.token, { code: 'LOGS', price: '100', validitySeconds: 86_400 });
  }, 180_000);
  afterAll(() => t?.close());

  const attempt = (username: string, reply: string, minutesAgo = 1, mac = 'AA:BB:CC:00:00:01') =>
    t.db.$executeRawUnsafe(`INSERT INTO radpostauth (username, pass, reply, callingstationid, authdate) VALUES ($1, NULL, $2, $3, now() - interval '${minutesAgo} minutes')`, username, reply, mac);
  const get = (token: string, qs = '') => t.call('GET', `/logs/logins${qs}`, { token });
  const subscriber = async () =>
    (await t.call('POST', '/subscribers', { token: adminA.token, headers: { 'idempotency-key': `logs-key-${++n}-${Date.now()}` }, body: { username: `logger${n}${Date.now() % 100000}`, fullName: 'L', planId: plan.id } })).body.subscriber;
  const voucher = async () => (await t.call('POST', '/voucher-batches', { token: adminA.token, body: { planId: plan.id, quantity: 1 } })).body.codes[0] as string;

  it('shows attempts for the provider\'s own vouchers and subscribers, newest first, with the account state', async () => {
    const sub = await subscriber();
    const code = await voucher();
    await attempt(sub.username, 'Access-Reject', 5); // inserted in time order, as FreeRADIUS does
    await attempt(code, 'Access-Accept', 3);
    await attempt(sub.username, 'Access-Accept', 1);
    const res = await get(adminA.token);
    expect(res.status).toBe(200);
    const mine = res.body.items.filter((i: any) => [sub.username, code].includes(i.username));
    expect(mine.map((i: any) => [i.username, i.accepted])).toEqual([[sub.username, true], [code, true], [sub.username, false]]);
    expect(mine[0]).toMatchObject({ mac: 'AA:BB:CC:00:00:01', account: { kind: 'SUBSCRIBER', status: 'ACTIVE', planCode: 'LOGS' } });
    expect(mine[1].account).toMatchObject({ kind: 'VOUCHER', status: 'UNUSED' });
    expect(JSON.stringify(res.body)).not.toMatch(/"pass"/);
  });
  it('says why a login was rejected', async () => {
    const reasonOf = async (data: Record<string, unknown>, mac?: string) => {
      const code = await voucher();
      if (Object.keys(data).length) await t.db.voucher.update({ where: { username: code }, data });
      await attempt(code, 'Access-Reject', 1, mac);
      return (await get(root.token, `?username=${code}`)).body.items[0].reason;
    };
    expect(await reasonOf({ status: 'DISABLED' })).toBe('disabled');
    expect(await reasonOf({ status: 'EXPIRED' })).toBe('expired');
    expect(await reasonOf({ status: 'DEPLETED' })).toBe('depleted');
    expect(await reasonOf({ status: 'REFUNDED' })).toBe('refunded');
    expect(await reasonOf({ deletedAt: new Date() })).toBe('deleted');
    expect(await reasonOf({ boundMac: 'AA-BB-CC-00-00-02' })).toBe('other_device');
    expect(await reasonOf({ boundMac: 'aa-bb-cc-00-00-01' })).toBe('check_password'); // the same device, written another way
    await attempt('OLDSYSTEM1', 'Access-Reject');
    expect((await get(root.token, '?username=OLDSYSTEM1')).body.items[0]).toMatchObject({ reason: 'unknown_account', account: null });
    const ok = await voucher();
    await attempt(ok, 'Access-Accept');
    expect((await get(adminA.token, `?username=${ok}`)).body.items[0].reason).toBeNull();
  });
  it('filters by username (any case), result and day, and pages', async () => {
    const sub = await subscriber();
    for (let i = 0; i < 5; i++) await attempt(sub.username, i % 2 ? 'Access-Accept' : 'Access-Reject', i + 1);
    expect((await get(adminA.token, `?username=${sub.username.toUpperCase()}`)).body.items).toHaveLength(5);
    expect((await get(adminA.token, `?username=${sub.username}&result=accepted`)).body.items).toHaveLength(2);
    expect((await get(adminA.token, `?username=${sub.username}&result=rejected`)).body.items).toHaveLength(3);
    // Khartoum days; the attempts are minutes old, so in the first minutes of a day they belong to yesterday.
    const day = (offset: number) => new Date(Date.now() + 2 * 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10);
    expect((await get(adminA.token, `?username=${sub.username}&from=${day(-1)}&to=${day(0)}`)).body.items).toHaveLength(5);
    expect((await get(adminA.token, `?username=${sub.username}&from=${day(1)}`)).body.items).toEqual([]);
    expect((await get(adminA.token, `?username=${sub.username}&to=2020-01-01`)).body.items).toEqual([]);
    expect((await get(adminA.token, `?from=2026-12-05&to=2026-12-01`)).status).toBe(400);
    const p1 = (await get(adminA.token, `?username=${sub.username}&limit=2`)).body;
    expect(p1.items).toHaveLength(2);
    const p2 = (await get(adminA.token, `?username=${sub.username}&limit=2&cursor=${p1.nextCursor}`)).body;
    expect(p2.items).toHaveLength(2);
    expect(p2.items[0].id).not.toBe(p1.items[1].id);
  });
  it('keeps one provider\'s attempts, and attempts for unknown names, from another', async () => {
    const sub = await subscriber();
    await attempt(sub.username, 'Access-Accept');
    await attempt('nobody-knows-me', 'Access-Reject');
    expect((await get(adminB.token, `?username=${sub.username}`)).body.items).toEqual([]);
    expect((await get(adminA.token, '?username=nobody-knows-me')).body.items).toEqual([]);
    expect((await get(root.token, '?username=nobody-knows-me')).body.items).toMatchObject([{ username: 'nobody-knows-me', accepted: false, account: null }]);
    expect((await get(root.token, `?username=${sub.username}&tenantId=${tenantB.id}`)).body.items).toEqual([]);
  });
  it('shows a reseller only their own customers', async () => {
    const r = await t.reseller({ tenantId: tenantA.id, balance: '50000' });
    const mine = (await t.call('POST', '/subscribers', { token: r.token, headers: { 'idempotency-key': `logs-r-${Date.now()}` }, body: { username: `rl${Date.now() % 1000000}`, fullName: 'R', planId: plan.id } })).body.subscriber;
    const other = await subscriber();
    await attempt(mine.username, 'Access-Accept');
    await attempt(other.username, 'Access-Accept');
    const names = (await get(r.token)).body.items.map((i: any) => i.username);
    expect(names).toContain(mine.username);
    expect(names).not.toContain(other.username);
  });
  it('needs a sign-in', async () => {
    expect((await t.call('GET', '/logs/logins')).status).toBe(401);
  });
});
