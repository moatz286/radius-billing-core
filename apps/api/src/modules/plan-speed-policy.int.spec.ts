import { applySpeedPolicies } from '@app/radius';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

const WG = (n: number) => `${String(n).padStart(43, 'C')}=`;
const MIB = 1048576;
// Khartoum is UTC+2.
const INSIDE = new Date('2026-12-07T01:30:00Z'); // 03:30 there
const OUTSIDE = new Date('2026-12-07T10:00:00Z'); // 12:00 there

describe.skipIf(!TEST_DB_URL)('plan speed rules: fair use and speed windows', () => {
  let t: TestApp;
  let tenant: { id: string };
  let admin: { token: string };
  let n = 0;
  let seq = 0;

  beforeAll(async () => {
    t = await startTestApp('radius_api_speedpolicy_test');
    tenant = await t.tenant('speedpolicy');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    await t.call('POST', '/nas', { token: admin.token, body: { shortname: 'SP', tunnelIp: '10.200.60.1', wgPublicKey: WG(1) } });
  }, 180_000);
  afterAll(() => t?.close());

  const mkPlan = async (o: Record<string, unknown> = {}) => {
    const res = await t.call('POST', '/plans', { token: admin.token, body: { code: `SP${++n}`, name: 'P', price: '1000', validitySeconds: 30 * 86_400, downKbps: 2048, upKbps: 512, ...o } });
    expect(res.status).toBe(201);
    return res.body;
  };
  const sub = async (planId: string) =>
    (await t.call('POST', '/subscribers', { token: admin.token, headers: { 'idempotency-key': `sp-key-${++n}-${Date.now()}` }, body: { username: `sp${++n}${Date.now() % 100000}`, fullName: 'S', planId } })).body.subscriber;
  /** An open session for the user, having moved this many bytes so far. */
  const online = async (username: string, octets = 0) => {
    await t.db.$executeRawUnsafe(
      `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime, acctinputoctets, acctoutputoctets) VALUES ($1, $1, $2, '10.200.60.1'::inet, now() - interval '3 minutes', now(), $3, 0)`,
      `sp-sess-${++seq}`, username, octets,
    );
  };
  const usage = (id: string, usedMiB: number) => t.call('POST', `/subscribers/${id}/usage`, { token: admin.token, headers: { 'idempotency-key': `sp-use-${++n}-${Date.now()}` }, body: { usedMiB } });
  const groupOf = async (username: string) => (await t.db.radusergroup.findFirstOrThrow({ where: { username } })).groupname;
  const rateOf = async (group: string) => (await t.db.radgroupreply.findFirst({ where: { groupname: group, attribute: 'Mikrotik-Rate-Limit' } }))?.value;
  const limitCommands = (username: string) => t.db.sessionCommand.findMany({ where: { username, kind: 'SET_LIMITS' }, orderBy: { createdAt: 'asc' } });
  const radiusGroupOf = async (planId: string) => (await t.db.plan.findUniqueOrThrow({ where: { id: planId } })).radiusGroup;

  describe('setting the rules', () => {
    it('stores fair use and windows, and writes them to the plan\'s groups', async () => {
      const plan = await mkPlan({ dataMiB: 1000, fairUse: { afterMiB: 100, downKbps: 512, upKbps: 128 }, speedWindows: [{ from: '03:00', to: '04:00', downKbps: 8192, upKbps: 2048 }] });
      expect(plan.fairUse).toEqual({ afterMiB: 100, downKbps: 512, upKbps: 128 });
      expect(plan.speedWindows).toEqual([{ from: '03:00', to: '04:00', downKbps: 8192, upKbps: 2048 }]);
      const group = await radiusGroupOf(plan.id);
      expect(await rateOf(`${group}_fup`)).toBe('128k/512k');
      const fupChecks = await t.db.radgroupcheck.findMany({ where: { groupname: `${group}_fup` } });
      const baseChecks = await t.db.radgroupcheck.findMany({ where: { groupname: group } });
      const asText = (rows: typeof fupChecks) => rows.map((c) => `${c.attribute}=${c.value}`).sort((a, b) => a.localeCompare(b));
      expect(asText(fupChecks)).toEqual(asText(baseChecks)); // the same caps, only slower
      expect((await mkPlan()).fairUse).toBeNull();
      expect(await t.db.radgroupreply.count({ where: { groupname: `${await radiusGroupOf((await mkPlan()).id)}_fup` } })).toBe(0);
    });

    it('refuses rules that make no sense', async () => {
      const bad = (body: Record<string, unknown>) => t.call('POST', '/plans', { token: admin.token, body: { code: `BAD${++n}`, name: 'P', price: '1', validitySeconds: 86_400, downKbps: 2048, upKbps: 512, ...body } });
      expect((await bad({ fairUse: { afterMiB: 10, downKbps: 4096, upKbps: 128 } })).status).toBe(400); // faster than the plan
      expect((await bad({ dataMiB: 100, fairUse: { afterMiB: 100, downKbps: 512, upKbps: 128 } })).status).toBe(400); // at the cap: never applies
      expect((await bad({ speedWindows: [{ from: '03:00', to: '03:00', downKbps: 8, upKbps: 8 }] })).status).toBe(400);
      expect((await bad({ speedWindows: [{ from: '25:00', to: '03:00', downKbps: 8, upKbps: 8 }] })).status).toBe(400);
      expect((await bad({ speedWindows: [{ from: '01:00', to: '05:00', downKbps: 8, upKbps: 8 }, { from: '04:00', to: '06:00', downKbps: 8, upKbps: 8 }] })).status).toBe(400); // overlap
      expect((await bad({ speedWindows: [{ from: '22:00', to: '02:00', downKbps: 8, upKbps: 8 }, { from: '01:00', to: '03:00', downKbps: 8, upKbps: 8 }] })).status).toBe(400); // overlap across midnight
      expect((await bad({ speedWindows: Array.from({ length: 5 }, (_, i) => ({ from: `0${i}:00`, to: `0${i}:30`, downKbps: 8, upKbps: 8 })) })).status).toBe(400); // five
      const ok = await bad({ speedWindows: [{ from: '22:00', to: '02:00', downKbps: 8, upKbps: 8 }, { from: '02:00', to: '06:00', downKbps: 8, upKbps: 8 }] });
      expect(ok.status).toBe(201); // touching is not overlapping
      const plan = await mkPlan({ fairUse: { afterMiB: 10, downKbps: 512, upKbps: 128 } });
      expect((await t.call('PATCH', `/plans/${plan.id}`, { token: admin.token, body: { downKbps: 256 } })).status).toBe(400); // the plan would drop below its own fair-use speed
    });
  });

  describe('fair use', () => {
    it('slows a subscriber past the line, tells their session, and restores them when usage is reset', async () => {
      const plan = await mkPlan({ dataMiB: 1000, fairUse: { afterMiB: 100, downKbps: 512, upKbps: 128 } });
      const group = await radiusGroupOf(plan.id);
      const s = await sub(plan.id);
      const quiet = await sub(plan.id);
      await online(s.username, 60 * MIB); // 60 so far in the open session
      await online(quiet.username, 10 * MIB);
      await usage(s.id, 50); // plus 50 in finished sessions: 110 in all
      const first = await applySpeedPolicies(t.db, { now: OUTSIDE });
      expect(first.throttled).toBe(1);
      expect(await groupOf(s.username)).toBe(`${group}_fup`);
      expect(await groupOf(quiet.username)).toBe(group);
      expect((await limitCommands(s.username)).map((c) => [c.status, (c.payload as any).rateLimit, c.reason])).toEqual([['PENDING', '128k/512k', 'fair-use']]);
      expect(await limitCommands(quiet.username)).toEqual([]);
      expect((await t.call('GET', `/subscribers/${s.id}`, { token: admin.token })).body.throttled).toBe(true);
      expect((await t.call('GET', `/subscribers/${quiet.id}`, { token: admin.token })).body.throttled).toBe(false);

      // Safe to repeat.
      expect((await applySpeedPolicies(t.db, { now: OUTSIDE })).throttled).toBe(0);
      expect(await limitCommands(s.username)).toHaveLength(1);

      // A renewal starts a new period; the next pass restores full speed.
      await t.call('POST', `/subscribers/${s.id}/renew`, { token: admin.token, headers: { 'idempotency-key': `sp-renew-${++n}-${Date.now()}` }, body: {} });
      await t.db.$executeRawUnsafe(`UPDATE radacct SET acctinputoctets = 0 WHERE username = $1`, s.username); // the session counted in the old period
      const back = await applySpeedPolicies(t.db, { now: OUTSIDE });
      expect(back.released).toBe(1);
      expect(await groupOf(s.username)).toBe(group);
      expect((await limitCommands(s.username)).map((c) => (c.payload as any).rateLimit)).toEqual(['128k/512k', '512k/2048k']);
      expect((await t.call('GET', `/subscribers/${s.id}`, { token: admin.token })).body.throttled).toBe(false);
    });

    it('lets extra quota lift the slowdown, and leaves inactive subscribers alone', async () => {
      const plan = await mkPlan({ dataMiB: 1000, fairUse: { afterMiB: 100, downKbps: 512, upKbps: 128 } });
      const group = await radiusGroupOf(plan.id);
      const s = await sub(plan.id);
      await usage(s.id, 120);
      await applySpeedPolicies(t.db, { now: OUTSIDE });
      expect(await groupOf(s.username)).toBe(`${group}_fup`);
      await t.call('POST', `/subscribers/${s.id}/quota`, { token: admin.token, headers: { 'idempotency-key': `sp-quota-${++n}-${Date.now()}` }, body: { extraMiB: 100 } });
      expect((await applySpeedPolicies(t.db, { now: OUTSIDE })).released).toBe(1);
      expect(await groupOf(s.username)).toBe(group);
      const idle = await sub(plan.id);
      await usage(idle.id, 500);
      await t.call('POST', `/subscribers/${idle.id}/disable`, { token: admin.token, body: {} });
      expect((await applySpeedPolicies(t.db, { now: OUTSIDE })).throttled).toBe(0);
    });

    it('moves people when the rule is edited or removed', async () => {
      const plan = await mkPlan({ fairUse: { afterMiB: 100, downKbps: 512, upKbps: 128 } });
      const group = await radiusGroupOf(plan.id);
      const s = await sub(plan.id);
      await online(s.username, 0);
      await usage(s.id, 200);
      await applySpeedPolicies(t.db, { now: OUTSIDE });
      expect(await groupOf(s.username)).toBe(`${group}_fup`);
      await t.call('PATCH', `/plans/${plan.id}`, { token: admin.token, body: { fairUse: { afterMiB: 100, downKbps: 256, upKbps: 64 } } });
      expect(await rateOf(`${group}_fup`)).toBe('64k/256k');
      expect((await limitCommands(s.username)).map((c) => (c.payload as any).rateLimit)).toEqual(['128k/512k', '64k/256k']);
      const removed = await t.call('PATCH', `/plans/${plan.id}`, { token: admin.token, body: { fairUse: null } });
      expect(removed.body.fairUse).toBeNull();
      expect(await groupOf(s.username)).toBe(group); // freed before the group went away
      expect(await t.db.radgroupreply.count({ where: { groupname: `${group}_fup` } })).toBe(0);
      expect((await limitCommands(s.username)).map((c) => (c.payload as any).rateLimit).at(-1)).toBe('512k/2048k');
    });
  });

  describe('speed windows', () => {
    it('rewrites the plan\'s speed when a window starts and ends, telling the sessions online, and repeats safely', async () => {
      const plan = await mkPlan({ dataMiB: 1000, fairUse: { afterMiB: 100, downKbps: 512, upKbps: 128 }, speedWindows: [{ from: '03:00', to: '04:00', downKbps: 8192, upKbps: 2048 }] });
      const group = await radiusGroupOf(plan.id);
      const [fast, slowed, offline] = [await sub(plan.id), await sub(plan.id), await sub(plan.id)];
      await online(fast.username);
      await online(slowed.username);
      await usage(slowed.id, 300);
      await applySpeedPolicies(t.db, { now: OUTSIDE }); // slows one, and settles the group at the daytime speed
      expect(await rateOf(group)).toBe('512k/2048k');
      const before = (await limitCommands(slowed.username)).length;

      const start = await applySpeedPolicies(t.db, { now: INSIDE });
      expect(start.windowsChanged).toBeGreaterThanOrEqual(1); // every plan in the database with a window is looked at; this one's group is checked below
      expect(await rateOf(group)).toBe('2048k/8192k');
      expect((await limitCommands(fast.username)).map((c) => [(c.payload as any).rateLimit, c.reason])).toEqual([['2048k/8192k', 'speed-window']]);
      expect(await limitCommands(slowed.username)).toHaveLength(before); // slowed by fair use: keeps that speed
      expect(await limitCommands(offline.username)).toEqual([]); // not online: gets it at the next login
      expect(await rateOf(`${group}_fup`)).toBe('128k/512k');

      expect((await applySpeedPolicies(t.db, { now: INSIDE })).windowsChanged).toBe(0);
      expect(await limitCommands(fast.username)).toHaveLength(1);

      const end = await applySpeedPolicies(t.db, { now: OUTSIDE });
      expect(end.windowsChanged).toBeGreaterThanOrEqual(1);
      expect(await rateOf(group)).toBe('512k/2048k');
      expect((await limitCommands(fast.username)).map((c) => (c.payload as any).rateLimit)).toEqual(['2048k/8192k', '512k/2048k']);
    });

    it('keeps a plan\'s burst outside the windows, and does nothing for plans without any', async () => {
      const plain = await mkPlan();
      await applySpeedPolicies(t.db, { now: INSIDE });
      expect(await rateOf(await radiusGroupOf(plain.id))).toBe('512k/2048k');
      const burst = await mkPlan({ burst: { downKbps: 4096, upKbps: 1024, thresholdDownKbps: 1024, thresholdUpKbps: 256, timeSeconds: 10 }, speedWindows: [{ from: '03:00', to: '04:00', downKbps: 8192, upKbps: 2048 }] });
      await applySpeedPolicies(t.db, { now: OUTSIDE });
      expect(await rateOf(await radiusGroupOf(burst.id))).toBe('512k/2048k 1024k/4096k 256k/1024k 10/10');
    });

    it('applies a window added to a plan, and its removal, at once', async () => {
      const plan = await mkPlan();
      const group = await radiusGroupOf(plan.id);
      await t.call('PATCH', `/plans/${plan.id}`, { token: admin.token, body: { speedWindows: [{ from: '00:00', to: '23:59', downKbps: 4096, upKbps: 1024 }] } });
      expect(await rateOf(group)).toBe('1024k/4096k');
      const removed = await t.call('PATCH', `/plans/${plan.id}`, { token: admin.token, body: { speedWindows: [] } });
      expect(removed.body.speedWindows).toEqual([]);
      expect(await rateOf(group)).toBe('512k/2048k');
    });
  });
});
