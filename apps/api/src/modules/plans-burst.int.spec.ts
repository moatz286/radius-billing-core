import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('plan burst limits', () => {
  let t: TestApp;
  let admin: { token: string };
  const burst = { downKbps: 4096, upKbps: 1024, thresholdDownKbps: 1500, thresholdUpKbps: 400, timeSeconds: 10 };
  const group = async (id: string) => (await t.db.plan.findUniqueOrThrow({ where: { id } })).radiusGroup;
  const rate = async (id: string) => (await t.db.radgroupreply.findFirstOrThrow({ where: { groupname: await group(id), attribute: 'Mikrotik-Rate-Limit' } })).value;
  let n = 0;
  const body = (o: Record<string, unknown> = {}) => ({ code: `BU${++n}`, name: 'Burst', price: '1000', validitySeconds: 86_400, downKbps: 2048, upKbps: 512, ...o });

  beforeAll(async () => {
    t = await startTestApp('radius_api_burst_test');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: (await t.tenant('burst')).id });
  }, 180_000);
  afterAll(() => t?.close());

  it('has no burst unless asked', async () => {
    const p = (await t.call('POST', '/plans', { token: admin.token, body: body() })).body;
    expect(p.burst).toBeNull();
    expect(await rate(p.id)).toBe('512k/2048k');
  });
  it('builds the rate limit with the burst, as up/down pairs', async () => {
    const res = await t.call('POST', '/plans', { token: admin.token, body: body({ burst }) });
    expect(res.status).toBe(201);
    expect(res.body.burst).toEqual(burst);
    expect(await rate(res.body.id)).toBe('512k/2048k 1024k/4096k 400k/1500k 10/10');
  });
  it('adds, changes and removes a burst, and tells those already online', async () => {
    const p = (await t.call('POST', '/plans', { token: admin.token, body: body() })).body;
    const dev = await t.call('POST', '/nas', { token: admin.token, body: { shortname: 'RB', tunnelIp: '10.200.9.20', wgPublicKey: `${'H'.repeat(43)}=` } });
    const [code] = (await t.call('POST', '/voucher-batches', { token: admin.token, body: { planId: p.id, quantity: 1 } })).body.codes;
    await t.db.$executeRawUnsafe(`INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime) VALUES ('b1', 'b1', $1, $2::inet, now(), now())`, code, dev.body.tunnelIp);
    const set = await t.call('PATCH', `/plans/${p.id}`, { token: admin.token, body: { burst } });
    expect(set.body.burst).toEqual(burst);
    expect(await rate(p.id)).toBe('512k/2048k 1024k/4096k 400k/1500k 10/10');
    const queued = await t.db.sessionCommand.findMany({ where: { username: code, kind: 'SET_LIMITS' } });
    expect(queued).toHaveLength(1);
    expect(queued[0].payload).toMatchObject({ rateLimit: '512k/2048k 1024k/4096k 400k/1500k 10/10' });
    expect((await t.call('PATCH', `/plans/${p.id}`, { token: admin.token, body: { name: 'Renamed' } })).body.burst).toEqual(burst); // untouched
    expect(await t.db.sessionCommand.count({ where: { username: code, kind: 'SET_LIMITS' } })).toBe(1); // no speed change, nothing queued
    expect((await t.call('PATCH', `/plans/${p.id}`, { token: admin.token, body: { burst: null } })).body.burst).toBeNull();
    expect(await rate(p.id)).toBe('512k/2048k');
    expect(await t.db.sessionCommand.count({ where: { username: code, kind: 'SET_LIMITS' } })).toBe(2);
  });
  it('refuses a burst below the plan speed or a threshold above the burst, checked against the new speed too', async () => {
    const post = (b: Record<string, unknown>) => t.call('POST', '/plans', { token: admin.token, body: body({ burst: b }) });
    expect((await post({ ...burst, downKbps: 1000 })).status).toBe(400);
    expect((await post({ ...burst, upKbps: 100 })).status).toBe(400);
    expect((await post({ ...burst, thresholdDownKbps: 5000 })).status).toBe(400);
    expect((await post({ ...burst, timeSeconds: 0 })).status).toBe(400);
    expect((await post({ downKbps: 4096 })).status).toBe(400); // half a burst
    const p = (await t.call('POST', '/plans', { token: admin.token, body: body({ burst }) })).body;
    expect((await t.call('PATCH', `/plans/${p.id}`, { token: admin.token, body: { downKbps: 8192, burst } })).status).toBe(400);
    expect((await t.call('PATCH', `/plans/${p.id}`, { token: admin.token, body: { downKbps: 3000, burst } })).status).toBe(200);
  });
  it('is refused by the database when only part of it is stored', async () => {
    const p = (await t.call('POST', '/plans', { token: admin.token, body: body() })).body;
    await expect(t.db.plan.update({ where: { id: p.id }, data: { burstDownKbps: 4096 } })).rejects.toThrow(/Plan_burst_all_or_none|check/i);
  });
});
