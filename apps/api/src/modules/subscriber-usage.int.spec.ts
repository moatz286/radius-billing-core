import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { khartoumToday } from '../common/khartoum.js';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('usage history, session history and top users', () => {
  let t: TestApp;
  let tenant: { id: string };
  let admin: { token: string };
  let plan: any;
  let plan2: any;
  let n = 0;
  const MIB = 1048576;

  beforeAll(async () => {
    t = await startTestApp('radius_api_subusage_test');
    tenant = await t.tenant('subusage');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    plan = await t.plan(admin.token, { code: 'US1', price: '1000', validitySeconds: 30 * 86_400 });
    plan2 = await t.plan(admin.token, { code: 'US2', price: '1000', validitySeconds: 30 * 86_400 });
  }, 180_000);
  afterAll(() => t?.close());

  const sub = async (token = admin.token, o: Record<string, unknown> = {}) =>
    (await t.call('POST', '/subscribers', { token, headers: { 'idempotency-key': `us-${++n}-${Date.now()}` }, body: { username: `us${++n}${Date.now() % 100000}`, fullName: `User ${n}`, planId: plan.id, ...o } })).body.subscriber;
  /** A session that started `daysAgo` Khartoum days ago at noon there. */
  const session = (username: string, daysAgo: number, input: number, output: number, seconds = 600, nas = '10.0.0.1') =>
    t.db.$executeRawUnsafe(
      `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime, acctstoptime, acctinputoctets, acctoutputoctets, acctsessiontime, acctterminatecause)
       VALUES ($1, $1, $2, $3::inet, (((current_date AT TIME ZONE 'Africa/Khartoum')::date - $4::int)::timestamp + interval '12 hours') AT TIME ZONE 'Africa/Khartoum', now(), now(), $5, $6, $7, 'User-Request')`,
      `us-${Math.random()}`, username, nas, daysAgo, input, output, seconds,
    );
  const day = (daysAgo: number) => new Date(Date.parse(`${khartoumToday()}T00:00:00Z`) - daysAgo * 86_400_000).toISOString().slice(0, 10);
  const history = (token: string, id: string, q = '') => t.call('GET', `/subscribers/${id}/usage-history${q}`, { token });

  it('totals the traffic per day, with empty days filled in, and a busiest day', async () => {
    const s = await sub();
    await session(s.username, 1, 10 * MIB, 90 * MIB, 600);
    await session(s.username, 1, 5 * MIB, 5 * MIB, 300);
    await session(s.username, 3, 1 * MIB, 3 * MIB, 60);
    const res = await history(admin.token, s.id, `?from=${day(4)}&to=${day(0)}`);
    expect(res.status).toBe(200);
    expect(res.body.days.map((d: any) => d.day)).toEqual([day(4), day(3), day(2), day(1), day(0)]);
    expect(res.body.days.find((d: any) => d.day === day(1))).toEqual({ day: day(1), sessions: 2, seconds: 900, inputOctets: 15 * MIB, outputOctets: 95 * MIB });
    expect(res.body.days.find((d: any) => d.day === day(2))).toMatchObject({ sessions: 0, seconds: 0, inputOctets: 0, outputOctets: 0 });
    expect(res.body.totals).toMatchObject({ sessions: 3, seconds: 960, inputOctets: 16 * MIB, outputOctets: 98 * MIB, busiestDay: { day: day(1), bytes: 110 * MIB } });
    expect(res.body.totals.averageBytesPerDay).toBe(Math.round((114 * MIB) / 5));
    expect((await history(admin.token, s.id)).body.days).toHaveLength(30); // the last 30 days by default
  });

  it('uses the daily rollup for days it has covered, and the sessions for the rest', async () => {
    const s = await sub();
    await session(s.username, 5, 1 * MIB, 1 * MIB); // a day the rollup has been through
    await session(s.username, 0, 2 * MIB, 2 * MIB); // today: not rolled up
    await t.db.$executeRawUnsafe(`INSERT INTO usage_daily (day, username, nasipaddress, sessions, session_seconds, input_octets, output_octets) VALUES ($1::date, $2, '10.0.0.1'::inet, 7, 7000, ${50 * MIB}, ${60 * MIB})`, day(5), s.username);
    await t.db.$executeRawUnsafe(`INSERT INTO usage_rollup_state (day, source_rows) VALUES ($1::date, 1) ON CONFLICT DO NOTHING`, day(5));
    const res = await history(admin.token, s.id, `?from=${day(5)}&to=${day(0)}`);
    expect(res.body.days[0]).toMatchObject({ day: day(5), sessions: 7, inputOctets: 50 * MIB }); // the rollup, not counted twice from the session
    expect(res.body.days[5]).toMatchObject({ day: day(0), sessions: 1, inputOctets: 2 * MIB });
  });

  it('pages through every session, newest first, and exports them as a CSV', async () => {
    const s = await sub();
    for (let i = 0; i < 5; i++) await session(s.username, i, MIB, 2 * MIB, 100 + i, '10.0.0.9');
    const first = await t.call('GET', `/subscribers/${s.id}/sessions?limit=2&from=${day(10)}&to=${day(0)}`, { token: admin.token });
    expect(first.body.items.map((i: any) => i.seconds)).toEqual([100, 101]);
    expect(first.body.items[0]).toMatchObject({ inputOctets: MIB, outputOctets: 2 * MIB, device: '10.0.0.9', terminateCause: 'User-Request' });
    const second = await t.call('GET', `/subscribers/${s.id}/sessions?limit=2&from=${day(10)}&to=${day(0)}&cursor=${first.body.nextCursor}`, { token: admin.token });
    expect(second.body.items.map((i: any) => i.seconds)).toEqual([102, 103]);
    const last = await t.call('GET', `/subscribers/${s.id}/sessions?limit=2&from=${day(10)}&to=${day(0)}&cursor=${second.body.nextCursor}`, { token: admin.token });
    expect(last.body.items.map((i: any) => i.seconds)).toEqual([104]);
    expect(last.body.nextCursor).toBeNull();
    const csv = await t.download(`/subscribers/${s.id}/sessions/export?from=${day(10)}&to=${day(0)}`, { token: admin.token });
    expect(csv.status).toBe(200);
    expect(csv.type).toContain('text/csv');
    expect(csv.headers.get('content-disposition')).toContain(`sessions-${s.username}-`);
    const lines = csv.data.toString('utf8').replace(/^﻿/, '').trim().split(/\r?\n/);
    expect(lines[0]).toBe('Started,Stopped,Seconds,Downloaded bytes,Uploaded bytes,IP,MAC,Device,Ended because');
    expect(lines).toHaveLength(6);
    expect(lines[1]).toContain(`,100,${2 * MIB},${MIB},`);
  });

  it('ranks the heaviest users, by data or time, within a reseller\'s own customers', async () => {
    const r = await t.reseller({ tenantId: tenant.id, balance: '100000' });
    const [big, mid, small, theirs] = [await sub(admin.token, { planId: plan2.id }), await sub(), await sub(), await sub(r.token)];
    await session(big.username, 1, 100 * MIB, 900 * MIB, 100);
    await session(mid.username, 1, 100 * MIB, 200 * MIB, 5000);
    await session(small.username, 1, 1 * MIB, 1 * MIB, 90_000);
    await session(theirs.username, 1, 10 * MIB, 20 * MIB, 10);
    const ours = [big.username, mid.username, small.username, theirs.username];
    const q = `from=${day(2)}&to=${day(0)}`;
    const byBytes = (await t.call('GET', `/reports/subscribers/top-usage?${q}&limit=100`, { token: admin.token })).body;
    expect(byBytes.items.filter((i: any) => ours.includes(i.username)).map((i: any) => i.username)).toEqual([big.username, mid.username, theirs.username, small.username]);
    expect(byBytes.items[0]).toMatchObject({ rank: 1, username: big.username, planCode: 'US2', totalBytes: 1000 * MIB, sessions: 1 });
    const byTime = (await t.call('GET', `/reports/subscribers/top-usage?${q}&limit=100&sort=seconds`, { token: admin.token })).body;
    expect(byTime.items.filter((i: any) => ours.includes(i.username))[0].username).toBe(small.username);
    expect((await t.call('GET', `/reports/subscribers/top-usage?${q}&limit=100&planId=${plan2.id}`, { token: admin.token })).body.items.map((i: any) => i.username)).toEqual([big.username]);
    expect((await t.call('GET', `/reports/subscribers/top-usage?${q}&limit=1`, { token: admin.token })).body.items).toHaveLength(1);
    const own = (await t.call('GET', `/reports/subscribers/top-usage?${q}&limit=100`, { token: r.token })).body.items;
    expect(own.map((i: any) => i.username)).toEqual([theirs.username]); // a reseller sees only their own customers
  });

  it('keeps to the viewer\'s own subscribers and sensible ranges', async () => {
    const r = await t.reseller({ tenantId: tenant.id, balance: '100000' });
    const mine = await sub(r.token);
    const notMine = await sub();
    expect((await history(r.token, mine.id)).status).toBe(200);
    expect((await history(r.token, notMine.id)).status).toBe(404);
    expect((await t.call('GET', `/subscribers/${notMine.id}/sessions`, { token: r.token })).status).toBe(404);
    const other = await t.user({ role: 'TENANT_ADMIN', tenantId: (await t.tenant('subusage-other')).id });
    expect((await history(other.token, mine.id)).status).toBe(404);
    expect((await history(admin.token, mine.id, `?from=${day(0)}&to=${day(5)}`)).status).toBe(400);
    expect((await history(admin.token, mine.id, '?from=2020-01-01&to=2026-12-01')).status).toBe(400); // more than a year
    expect((await t.call('GET', `/subscribers/${mine.id}/sessions?cursor=abc`, { token: admin.token })).status).toBe(400);
  });
});
