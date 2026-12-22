import { networkInterfaces } from 'node:os';
import { applySpeedPolicies, runVoucherLifecycle } from '@app/radius';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RadiusClient } from '../testing/radius-client.js';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

/**
 * The whole chain against a real FreeRADIUS: the API provisions a voucher, FreeRADIUS reads it
 * from the database to log it in, accounting flows back into radacct, and the maintained usage
 * counters feed the next login decision.
 *
 * Needs FreeRADIUS running on the same database: infra/freeradius/e2e.sh starts everything.
 */
const HOST = process.env.FREERADIUS_HOST;
const DB = process.env.FREERADIUS_DB ?? 'radius_fr_e2e';

describe.skipIf(!TEST_DB_URL || !HOST)('FreeRADIUS end to end', () => {
  let t: TestApp;
  let admin: { token: string };
  let radius: RadiusClient;
  let plan: any;
  let seq = 0;
  const ownAddress = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)!.address;

  const newCodes = async (p: any, quantity = 1) =>
    (await t.call('POST', '/voucher-batches', { token: admin.token, body: { planId: p.id, quantity } })).body.codes as string[];
  const login = (code: string, password = code) => radius.login({ username: code, password });
  const sessionId = () => `sess-${Date.now()}-${++seq}`;
  const usage = (code: string) => t.db.voucherUsage.findUniqueOrThrow({ where: { username: code } });
  const sessions = (code: string) => t.db.$queryRawUnsafe<any[]>(`SELECT * FROM radacct WHERE username = $1 ORDER BY radacctid`, code);

  beforeAll(async () => {
    t = await startTestApp(DB, { reuse: true });
    radius = new RadiusClient(HOST!, process.env.FREERADIUS_SECRET ?? 'testing123');
    const tenant = await t.tenant('fr');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    plan = await t.plan(admin.token, { code: 'FR', downKbps: 1024, upKbps: 512, uptimeSeconds: 600, dataMiB: 100, interimInterval: 60, validitySeconds: 86_400 });
  }, 180_000);
  afterAll(() => t?.close());

  describe('logging in', () => {
    it('accepts a voucher the API just created and tells the NAS its plan', async () => {
      const [code] = await newCodes(plan);
      const r = await login(code);
      expect(r.accepted).toBe(true);
      expect(r.rateLimit).toBe('512k/1024k'); // up/down, as the router reads it
      expect(r.interimInterval).toBe(60);
      expect(r.sessionTimeout).toBe(600); // the plan's online time, none used yet
    });

    it('refuses a wrong password and an unknown voucher', async () => {
      const [code] = await newCodes(plan);
      expect((await login(code, 'WRONGPASS')).accepted).toBe(false);
      expect((await login('NOSUCHVOUCHER')).accepted).toBe(false);
    });

    it.each([{ chap: false }, { chap: true }])('lets a card in by its code alone, as a login page with one box sends it (chap: $chap)', async ({ chap }) => {
      const [code] = await newCodes(plan);
      const attempt = async (password: string) => (await radius.login({ username: code!, password, chap })).accepted;
      expect(await attempt('')).toBe(true);
      expect(await attempt(code!)).toBe(true);
      expect(await attempt('WRONGPASS')).toBe(false);
      await t.call('POST', `/vouchers/${code}/disable`, { token: admin.token });
      expect(await attempt('')).toBe(false);
      expect((await radius.login({ username: 'NOSUCHVOUCHER', password: '', chap })).accepted).toBe(false);
    });

    it.each([{ chap: false }, { chap: true }])('still asks a subscriber for their password (chap: $chap)', async ({ chap }) => {
      const username = `nopass${++seq}`;
      const res = await t.call('POST', '/subscribers', { token: admin.token, headers: { 'idempotency-key': `fr-nopass-${seq}-${Date.now()}` }, body: { username, password: 'Passw0rdBlank1', fullName: 'F', planId: plan.id } });
      expect(res.status).toBe(201);
      expect((await radius.login({ username, password: 'Passw0rdBlank1', chap })).accepted).toBe(true);
      expect((await radius.login({ username, password: '', chap })).accepted).toBe(false);
      expect((await radius.login({ username, password: username, chap })).accepted).toBe(false);
    });

    it('refuses a disabled voucher and accepts it again once enabled', async () => {
      const [code] = await newCodes(plan);
      expect((await login(code)).accepted).toBe(true);
      await t.call('POST', `/vouchers/${code}/disable`, { token: admin.token });
      expect((await login(code)).accepted).toBe(false);
      await t.call('POST', `/vouchers/${code}/enable`, { token: admin.token });
      expect((await login(code)).accepted).toBe(true);
    });

    it('records every attempt in radpostauth', async () => {
      const [code] = await newCodes(plan);
      await login(code);
      await login(code, 'WRONGPASS');
      const rows = await t.db.radpostauth.findMany({ where: { username: code }, orderBy: { id: 'asc' } });
      expect(rows.map((r) => r.reply)).toEqual(['Access-Accept', 'Access-Reject']);
      // The password a user typed is never stored, neither the right one nor the wrong one.
      expect(rows.map((r) => r.pass)).toEqual(['', '']);
      expect(rows.flatMap((r) => Object.values(r)).map(String).join('|')).not.toContain('WRONGPASS');
    });
  });

  describe('accounting', () => {
    it('follows a session from start to stop and counts its usage exactly once', async () => {
      const [code] = await newCodes(plan);
      const id = sessionId();
      await radius.account({ username: code, sessionId: id, type: 'start', framedIp: '10.5.0.20' });
      let rows = await sessions(code);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ acctstoptime: null, callingstationid: 'DE-AD-BE-EF-00-01', framedipaddress: '10.5.0.20' });
      // The device is recorded by the address its packets came from (here, this container), not by
      // the NAS-IP-Address the packet claims (10.200.1.2).
      expect(rows[0].nasipaddress).toBe(ownAddress);

      await radius.account({ username: code, sessionId: id, type: 'interim', seconds: 120, inputOctets: 5000, outputOctets: 9000 });
      rows = await sessions(code);
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].acctsessiontime)).toBe(120);
      expect(Number(rows[0].acctinputoctets)).toBe(5000);
      expect((await usage(code))).toMatchObject({ closedOctets: 0n, closedSeconds: 0 }); // open sessions are not counted yet

      await radius.account({ username: code, sessionId: id, type: 'stop', seconds: 300, inputOctets: 10_000, outputOctets: 20_000, terminateCause: 1 });
      rows = await sessions(code);
      expect(rows).toHaveLength(1);
      expect(rows[0].acctstoptime).not.toBeNull();
      expect(Number(rows[0].acctsessiontime)).toBe(300);
      expect(rows[0].acctterminatecause).toBe('User-Request');
      expect(await usage(code)).toMatchObject({ closedOctets: 30_000n, closedSeconds: 300 });
    });

    it('does not count a session twice when the NAS retransmits its Stop or its Start', async () => {
      const [code] = await newCodes(plan);
      const id = sessionId();
      await radius.account({ username: code, sessionId: id, type: 'start' });
      await radius.account({ username: code, sessionId: id, type: 'start' }); // retransmitted
      expect(await sessions(code)).toHaveLength(1);
      const stop = { username: code, sessionId: id, type: 'stop' as const, seconds: 60, inputOctets: 1000, outputOctets: 2000 };
      await radius.account(stop);
      await radius.account(stop); // retransmitted: the first ack was lost
      await radius.account(stop);
      expect(await sessions(code)).toHaveLength(1);
      expect(await usage(code)).toMatchObject({ closedOctets: 3000n, closedSeconds: 60 });
    });

    it('still records a session whose Start was lost', async () => {
      const [code] = await newCodes(plan);
      const id = sessionId();
      await radius.account({ username: code, sessionId: id, type: 'interim', seconds: 90, inputOctets: 100, outputOctets: 200 });
      expect(await sessions(code)).toHaveLength(1);
      await radius.account({ username: code, sessionId: id, type: 'stop', seconds: 150, inputOctets: 300, outputOctets: 400 });
      const rows = await sessions(code);
      expect(rows).toHaveLength(1);
      expect(rows[0].acctstoptime).not.toBeNull();
      expect(await usage(code)).toMatchObject({ closedOctets: 700n, closedSeconds: 150 });
    });

    it('adds up usage across sessions', async () => {
      const [code] = await newCodes(plan);
      for (const s of [100, 200, 50]) {
        const id = sessionId();
        await radius.account({ username: code, sessionId: id, type: 'start' });
        await radius.account({ username: code, sessionId: id, type: 'stop', seconds: s, inputOctets: s * 10, outputOctets: s * 10 });
      }
      expect(await usage(code)).toMatchObject({ closedSeconds: 350, closedOctets: 7000n });
    });

    it('handles traffic beyond 4 GiB (Acct-*-Gigawords)', async () => {
      const [code] = await newCodes(plan);
      const id = sessionId();
      await radius.account({ username: code, sessionId: id, type: 'start' });
      // 2 gigaword units (2 x 4 GiB) plus 1000 octets, each way.
      await radius.account({ username: code, sessionId: id, type: 'stop', seconds: 10, inputOctets: 1000, outputOctets: 1000, gigawords: 2 });
      expect(Number((await usage(code)).closedOctets)).toBe(2 * (2 * 2 ** 32 + 1000));
    });
  });

  describe('ending a live session', () => {
    it('finds a session FreeRADIUS recorded, and queues its disconnect when the voucher is disabled', async () => {
      // Register this machine as the device that carried the session.
      await t.db.nasDevice.create({ data: { tenantId: (await t.db.tenant.findFirstOrThrow({ where: { slug: 'fr' } })).id, nasname: ownAddress, tunnelIp: ownAddress, shortname: 'e2e', secret: 'testing123', wgPublicKey: 'e2e-key' } });
      const [code] = await newCodes(plan);
      const id = sessionId();
      await radius.account({ username: code, sessionId: id, type: 'start' });
      await t.call('POST', `/vouchers/${code}/disable`, { token: admin.token });
      const queued = await t.db.sessionCommand.findMany({ where: { username: code } });
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({ kind: 'DISCONNECT', status: 'PENDING', nasIp: ownAddress, reason: 'voucher-disabled' });
      // The router names the session by the Acct-Session-Id it sent in its own accounting.
      expect(queued[0].acctSessionId).toBe(id);
    });
  });

  describe('the plan’s limits', () => {
    it('lets a voucher in while it has time left, and tells the NAS exactly how much', async () => {
      const [code] = await newCodes(plan);
      const id = sessionId();
      await radius.account({ username: code, sessionId: id, type: 'start' });
      await radius.account({ username: code, sessionId: id, type: 'stop', seconds: 250, inputOctets: 1, outputOctets: 1 });
      const r = await login(code);
      expect(r.accepted).toBe(true);
      expect(r.sessionTimeout).toBe(350); // 600 - 250
    });

    it('refuses a voucher whose online time is used up, and the lifecycle marks it depleted', async () => {
      const [code] = await newCodes(plan);
      const id = sessionId();
      await radius.account({ username: code, sessionId: id, type: 'start' });
      await radius.account({ username: code, sessionId: id, type: 'stop', seconds: 600, inputOctets: 1, outputOctets: 1 });
      expect((await login(code)).accepted).toBe(false);
      await runVoucherLifecycle(t.db);
      expect((await t.db.voucher.findUniqueOrThrow({ where: { username: code } })).status).toBe('DEPLETED');
    });

    it('refuses a voucher whose data is used up', async () => {
      const small = await t.plan(admin.token, { code: 'SMALL', dataMiB: 1, validitySeconds: 86_400 });
      const [code] = await newCodes(small);
      expect((await login(code)).accepted).toBe(true);
      const id = sessionId();
      await radius.account({ username: code, sessionId: id, type: 'start' });
      await radius.account({ username: code, sessionId: id, type: 'stop', seconds: 30, inputOctets: 700_000, outputOctets: 400_000 }); // 1.05 MB > 1 MiB
      expect((await login(code)).accepted).toBe(false);
    });

    it('enforces a data cap above 4 GiB', async () => {
      const big = await t.plan(admin.token, { code: 'BIG', dataMiB: 10_240, validitySeconds: 86_400 }); // 10 GiB
      const [code] = await newCodes(big);
      const id = sessionId();
      await radius.account({ username: code, sessionId: id, type: 'start' });
      await radius.account({ username: code, sessionId: id, type: 'stop', seconds: 30, inputOctets: 0, outputOctets: 0, gigawords: 1 }); // 4 GiB each way = 8 GiB
      expect((await login(code)).accepted).toBe(true);
      const id2 = sessionId();
      await radius.account({ username: code, sessionId: id2, type: 'start' });
      await radius.account({ username: code, sessionId: id2, type: 'stop', seconds: 30, inputOctets: 0, outputOctets: 0, gigawords: 1 }); // 16 GiB total
      expect((await login(code)).accepted).toBe(false);
    });

    it('allows only as many simultaneous sessions as the plan says', async () => {
      const [code] = await newCodes(plan); // one at a time
      const id = sessionId();
      expect((await login(code)).accepted).toBe(true);
      await radius.account({ username: code, sessionId: id, type: 'start' });
      expect((await login(code)).accepted).toBe(false); // already online
      await radius.account({ username: code, sessionId: id, type: 'stop', seconds: 5, inputOctets: 1, outputOctets: 1 });
      expect((await login(code)).accepted).toBe(true);
    });

    it('starts the clock at the first login, and then refuses the voucher once its life ends', async () => {
      const [code] = await newCodes(plan);
      const id = sessionId();
      await radius.account({ username: code, sessionId: id, type: 'start' });
      await radius.account({ username: code, sessionId: id, type: 'stop', seconds: 5, inputOctets: 1, outputOctets: 1 });

      await runVoucherLifecycle(t.db);
      const v = await t.db.voucher.findUniqueOrThrow({ where: { username: code } });
      expect(v.status).toBe('ACTIVE');
      expect(v.expiresAt!.getTime() - v.activatedAt!.getTime()).toBe(86_400_000);
      expect(await t.db.radcheck.count({ where: { username: code, attribute: 'Expiration' } })).toBe(1);
      const ok = await login(code);
      expect(ok.accepted).toBe(true);
      expect(ok.sessionTimeout).toBeLessThanOrEqual(595); // the plan's remaining time wins over a day of life

      // The day passes: FreeRADIUS refuses on the Expiration row alone, before any job runs.
      await t.db.radcheck.updateMany({ where: { username: code, attribute: 'Expiration' }, data: { value: 'Jan 01 2020 00:00:00' } });
      expect((await login(code)).accepted).toBe(false);
    });
  });

  describe('speed rules', () => {
    const subscriber = async (planId: string) => {
      const username = `fup${Date.now() % 1_000_000}${++seq}`;
      const res = await t.call('POST', '/subscribers', { token: admin.token, headers: { 'idempotency-key': `fr-key-${seq}-${Date.now()}` }, body: { username, password: 'Passw0rdSpeed1', fullName: 'F', planId } });
      expect(res.status).toBe(201);
      return { username, id: res.body.subscriber.id as string, login: () => radius.login({ username, password: 'Passw0rdSpeed1' }) };
    };

    it('logs a subscriber in at the slower speed once fair use has slowed them, and at full speed again after a renewal', async () => {
      const fair = await t.plan(admin.token, { code: `FRFUP${++seq}`, downKbps: 1024, upKbps: 512, validitySeconds: 86_400, fairUse: { afterMiB: 50, downKbps: 256, upKbps: 64 } });
      const s = await subscriber(fair.id);
      expect((await s.login()).rateLimit).toBe('512k/1024k');
      await t.call('POST', `/subscribers/${s.id}/usage`, { token: admin.token, headers: { 'idempotency-key': `fr-use-${seq}-${Date.now()}` }, body: { usedMiB: 60 } });
      expect((await applySpeedPolicies(t.db)).throttled).toBeGreaterThanOrEqual(1);
      const slow = await s.login();
      expect(slow.accepted).toBe(true);
      expect(slow.rateLimit).toBe('64k/256k'); // the plan's own caps, only slower
      await t.call('POST', `/subscribers/${s.id}/renew`, { token: admin.token, headers: { 'idempotency-key': `fr-renew-${seq}-${Date.now()}` }, body: {} });
      await applySpeedPolicies(t.db);
      expect((await s.login()).rateLimit).toBe('512k/1024k');
    });

    it('logs people in at the speed of the window in force', async () => {
      const night = await t.plan(admin.token, { code: `FRWIN${++seq}`, downKbps: 1024, upKbps: 512, validitySeconds: 86_400, speedWindows: [{ from: '03:00', to: '04:00', downKbps: 4096, upKbps: 1024 }] });
      const s = await subscriber(night.id);
      await applySpeedPolicies(t.db, { now: new Date('2026-12-07T01:30:00Z') }); // 03:30 in Khartoum
      expect((await s.login()).rateLimit).toBe('1024k/4096k');
      await applySpeedPolicies(t.db, { now: new Date('2026-12-07T10:00:00Z') }); // noon
      expect((await s.login()).rateLimit).toBe('512k/1024k');
    });
  });
});
