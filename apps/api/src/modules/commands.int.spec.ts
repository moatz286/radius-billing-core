import { runVoucherLifecycle } from '@app/radius';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

const WG = (n: number) => `${String(n).padStart(43, 'B')}=`;

describe.skipIf(!TEST_DB_URL)('ending and changing live sessions', () => {
  let t: TestApp;
  let tenantA: { id: string };
  let tenantB: { id: string };
  let adminA: { token: string; id: string };
  let adminB: { token: string };
  let plan: any;
  let seq = 0;

  const openSession = async (code: string, nasIp = '10.200.50.1') => {
    const id = `sess-${++seq}`;
    await t.db.$executeRawUnsafe(
      `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime) VALUES ($1, $1, $2, $3::inet, now() - interval '3 minutes')`,
      id, code, nasIp,
    );
    return { sessionId: id, radacctId: String((await t.db.$queryRawUnsafe<{ radacctid: bigint }[]>(`SELECT radacctid FROM radacct WHERE acctsessionid = $1`, id))[0].radacctid) };
  };
  const newVoucher = async (p = plan) => (await t.call('POST', '/voucher-batches', { token: adminA.token, body: { planId: p.id, quantity: 1 } })).body.codes[0] as string;
  const commands = (where: object = {}) => t.db.sessionCommand.findMany({ where, orderBy: { createdAt: 'asc' } });

  beforeAll(async () => {
    t = await startTestApp('radius_api_commands_test');
    tenantA = await t.tenant('alpha');
    tenantB = await t.tenant('beta');
    adminA = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantA.id });
    adminB = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantB.id });
    await t.call('POST', '/nas', { token: adminA.token, body: { shortname: 'A', tunnelIp: '10.200.50.1', wgPublicKey: WG(1) } });
    await t.call('POST', '/nas', { token: adminB.token, body: { shortname: 'B', tunnelIp: '10.200.50.2', wgPublicKey: WG(2) } });
    plan = await t.plan(adminA.token, { code: 'LIVE', upKbps: 512, downKbps: 2048 });
  }, 180_000);
  afterAll(() => t?.close());

  describe('an admin disconnects a session', () => {
    it('queues a disconnect for an online session, and says what became of it', async () => {
      const code = await newVoucher();
      const s = await openSession(code);
      const res = await t.call('POST', `/sessions/${s.radacctId}/disconnect`, { token: adminA.token });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ status: 'PENDING', commandId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
      expect((await commands({ id: res.body.commandId }))[0]).toMatchObject({ kind: 'DISCONNECT', username: code, acctSessionId: s.sessionId, nasIp: '10.200.50.1', reason: 'admin', requestedBy: adminA.id, tenantId: tenantA.id });

      const list = await t.call('GET', '/sessions/commands', { token: adminA.token });
      expect(list.body.find((c: any) => c.id === res.body.commandId)).toMatchObject({ kind: 'DISCONNECT', status: 'PENDING', voucher: code, reason: 'admin' });
      expect((await t.call('GET', '/sessions/commands?status=FAILED', { token: adminA.token })).body).toEqual([]);
    });

    it('does not queue a second one while the first waits', async () => {
      const s = await openSession(await newVoucher());
      expect((await t.call('POST', `/sessions/${s.radacctId}/disconnect`, { token: adminA.token })).status).toBe(201);
      const again = await t.call('POST', `/sessions/${s.radacctId}/disconnect`, { token: adminA.token });
      expect(again.status).toBe(409);
      expect(again.body).toMatchObject({ code: 'SESSION_ALREADY_QUEUED', statusCode: 409 });
    });

    it('refuses another tenant’s session, a finished one, an unknown one, and a reseller', async () => {
      const s = await openSession(await newVoucher());
      expect((await t.call('POST', `/sessions/${s.radacctId}/disconnect`, { token: adminB.token })).status).toBe(404);
      await t.db.$executeRawUnsafe(`UPDATE radacct SET acctstoptime = now() WHERE radacctid = $1::bigint`, s.radacctId);
      expect((await t.call('POST', `/sessions/${s.radacctId}/disconnect`, { token: adminA.token })).status).toBe(404);
      expect((await t.call('POST', '/sessions/999999999/disconnect', { token: adminA.token })).status).toBe(404);
      const live = await openSession(await newVoucher());
      const r = await t.reseller({ tenantId: tenantA.id });
      expect((await t.call('POST', `/sessions/${live.radacctId}/disconnect`, { token: r.token })).status).toBe(403);
      expect((await t.call('POST', '/sessions/not-a-number/disconnect', { token: adminA.token })).status).toBe(400);
    });

    it('shows a tenant only its own commands', async () => {
      const mine = (await t.call('GET', '/sessions/commands', { token: adminA.token })).body;
      const theirs = (await t.call('GET', '/sessions/commands', { token: adminB.token })).body;
      expect(mine.length).toBeGreaterThan(0);
      expect(theirs).toEqual([]);
    });
  });

  describe('things that must end a session', () => {
    it('disabling a voucher disconnects whoever is using it', async () => {
      const code = await newVoucher();
      const s = await openSession(code);
      await t.call('POST', `/vouchers/${code}/disable`, { token: adminA.token });
      const c = await commands({ username: code });
      expect(c).toHaveLength(1);
      expect(c[0]).toMatchObject({ kind: 'DISCONNECT', acctSessionId: s.sessionId, reason: 'voucher-disabled', requestedBy: adminA.id });
    });

    it('disabling a voucher nobody is using queues nothing', async () => {
      const code = await newVoucher();
      await t.call('POST', `/vouchers/${code}/disable`, { token: adminA.token });
      expect(await commands({ username: code })).toEqual([]);
    });

    it('a voucher that expires or runs out is disconnected, not just refused at the next login', async () => {
      const expiring = await newVoucher();
      const spent = await newVoucher((await t.plan(adminA.token, { code: 'SPENT', uptimeSeconds: 600 })));
      await openSession(expiring);
      await openSession(spent);
      await t.db.voucher.update({ where: { username: expiring }, data: { status: 'ACTIVE', activatedAt: new Date(Date.now() - 7200_000), expiresAt: new Date(Date.now() - 1000) } });
      await t.db.voucher.update({ where: { username: spent }, data: { status: 'ACTIVE', activatedAt: new Date(), expiresAt: new Date(Date.now() + 3600_000) } });
      await t.db.voucherUsage.update({ where: { username: spent }, data: { closedSeconds: 600 } });
      await runVoucherLifecycle(t.db);
      expect((await commands({ username: expiring }))[0]).toMatchObject({ reason: 'voucher-expired', requestedBy: 'system' });
      expect((await commands({ username: spent }))[0]).toMatchObject({ reason: 'voucher-depleted', requestedBy: 'system' });
      await runVoucherLifecycle(t.db); // nothing new the second time
      expect(await commands({ username: expiring })).toHaveLength(1);
    });
  });

  describe('editing a plan’s speed', () => {
    it('tells everyone online on it, and nobody else', async () => {
      const speedPlan = await t.plan(adminA.token, { code: 'SPEED', upKbps: 512, downKbps: 2048 });
      const online = await newVoucher(speedPlan);
      const offline = await newVoucher(speedPlan);
      const otherPlan = await newVoucher(plan);
      await openSession(online);
      await openSession(otherPlan);
      await t.call('PATCH', `/plans/${speedPlan.id}`, { token: adminA.token, body: { upKbps: 1024, downKbps: 4096 } });
      const queued = await commands({ kind: 'SET_LIMITS' });
      expect(queued.filter((c) => c.username === offline || c.username === otherPlan)).toEqual([]);
      const mine = queued.filter((c) => c.username === online);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ reason: 'plan-changed', payload: { rateLimit: '1024k/4096k' } });
    });

    it('queues nothing when the change is not about speed', async () => {
      const p = await t.plan(adminA.token, { code: 'NOSPEED' });
      await openSession(await newVoucher(p));
      const before = (await commands({ kind: 'SET_LIMITS' })).length;
      await t.call('PATCH', `/plans/${p.id}`, { token: adminA.token, body: { name: 'Renamed', price: 99 } });
      expect(await commands({ kind: 'SET_LIMITS' })).toHaveLength(before);
    });
  });
});
