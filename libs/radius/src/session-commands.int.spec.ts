import { execSync } from 'node:child_process';
import { PrismaClient } from '@app/database';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { disconnectSession } from './coa.js';
import { FakeNas } from './fake-nas.js';
import { ATTR_TYPE, MIKROTIK_RATE_LIMIT, MIKROTIK_VENDOR } from './packet.js';
import { backoffSeconds, runSessionCommands, udpSender } from './session-command-runner.js';
import { enqueueDisconnectForSession, enqueueDisconnects, enqueueLimitChange } from './session-commands.js';

// Needs a real Postgres: TEST_DATABASE_URL=postgresql://postgres:pw@pg:5432/radius_test
const PG = process.env.TEST_DATABASE_URL;
const DB_NAME = 'radius_commands_test';
const SECRET = 'device-shared-secret';

describe('backoffSeconds', () => {
  it('doubles from 30 seconds and stops at 10 minutes', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 10].map(backoffSeconds)).toEqual([30, 60, 120, 240, 480, 600, 600, 600]);
  });
});

describe.skipIf(!PG)('device commands', () => {
  let db: PrismaClient;
  let tenantId: string;
  let planId: string;
  let nas: FakeNas | null = null;
  let seq = 0;

  beforeAll(async () => {
    const admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: PG }) });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE ${DB_NAME}`);
    await admin.$disconnect();
    const u = new URL(PG!);
    u.pathname = `/${DB_NAME}`;
    execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: u.toString() }, stdio: 'pipe' });
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: u.toString() }) });
    tenantId = (await db.tenant.create({ data: { slug: 'cmd', name: 'Cmd' } })).id;
    planId = (await db.plan.create({ data: { tenantId, code: 'P', name: 'P', price: '1', validitySeconds: 3600, downKbps: 1024, upKbps: 512, radiusGroup: 'plan_p' } })).id;
  }, 180_000);
  afterAll(() => db?.$disconnect());
  beforeEach(() => db.$executeRawUnsafe('TRUNCATE "SessionCommand", radacct, "Voucher", nas RESTART IDENTITY'));
  afterEach(async () => {
    await nas?.close();
    nas = null;
  });

  /** A registered device at 127.0.0.1 (where the fake router listens). */
  const device = (o: { active?: boolean } = {}) =>
    db.nasDevice.create({ data: { tenantId, nasname: '127.0.0.1', tunnelIp: '127.0.0.1', shortname: 'fake', secret: SECRET, wgPublicKey: `k${++seq}`, isActive: o.active ?? true } });
  const session = async (username: string, o: { open?: boolean; id?: string; nasIp?: string } = {}) => {
    const id = o.id ?? `sess-${++seq}`;
    await db.$executeRawUnsafe(
      `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime ${o.open === false ? ', acctstoptime' : ''})
       VALUES ($1, $1, $2, $3::inet, now() - interval '5 minutes' ${o.open === false ? ', now()' : ''})`,
      id, username, o.nasIp ?? '127.0.0.1',
    );
    return id;
  };
  const voucher = (username: string) => db.voucher.create({ data: { tenantId, planId, username } });
  const run = (extra: Parameters<typeof runSessionCommands>[1] = {}) =>
    runSessionCommands(db, { sender: udpSender({ port: nas!.port, timeoutMs: 400 }), ...extra });
  const commands = () => db.sessionCommand.findMany({ orderBy: { createdAt: 'asc' } });

  describe('queueing', () => {
    it('queues one disconnect per open session of the given vouchers, and ignores everything else', async () => {
      await device();
      await session('AAA', { id: 's1' });
      await session('AAA', { id: 's2' });
      await session('AAA', { id: 'closed', open: false });
      await session('BBB', { id: 's3' });
      await session('CCC', { id: 'other-device', nasIp: '10.9.9.9' }); // no such device registered
      expect(await db.$transaction((tx) => enqueueDisconnects(tx, ['AAA', 'CCC'], 'voucher-expired', 'system'))).toBe(2);
      const rows = await commands();
      expect(rows.map((r) => r.acctSessionId).sort((a, b) => a.localeCompare(b))).toEqual(['s1', 's2']);
      expect(rows[0]).toMatchObject({ kind: 'DISCONNECT', status: 'PENDING', username: 'AAA', nasIp: '127.0.0.1', reason: 'voucher-expired', requestedBy: 'system', tenantId });
    });

    it('does not queue the same disconnect twice, however often it is asked', async () => {
      await device();
      await session('AAA', { id: 's1' });
      await db.$transaction((tx) => enqueueDisconnects(tx, ['AAA'], 'voucher-disabled', 'u1'));
      expect(await db.$transaction((tx) => enqueueDisconnects(tx, ['AAA'], 'voucher-expired', 'system'))).toBe(0);
      expect(await db.sessionCommand.count()).toBe(1);
    });

    it('queues again once the earlier command is finished, and skips a switched-off device', async () => {
      const d = await device();
      await session('AAA', { id: 's1' });
      await db.$transaction((tx) => enqueueDisconnects(tx, ['AAA'], 'voucher-disabled', 'u1'));
      await db.sessionCommand.updateMany({ data: { status: 'FAILED' } });
      expect(await db.$transaction((tx) => enqueueDisconnects(tx, ['AAA'], 'voucher-disabled', 'u1'))).toBe(1);
      await db.sessionCommand.deleteMany();
      await db.nasDevice.update({ where: { id: d.id }, data: { isActive: false } });
      expect(await db.$transaction((tx) => enqueueDisconnects(tx, ['AAA'], 'voucher-disabled', 'u1'))).toBe(0);
    });

    it('queues a disconnect for one session by its id, once', async () => {
      await device();
      await session('AAA', { id: 's1' });
      const radacctId = String((await db.$queryRawUnsafe<{ radacctid: bigint }[]>(`SELECT radacctid FROM radacct LIMIT 1`))[0].radacctid);
      const first = await db.$transaction((tx) => enqueueDisconnectForSession(tx, { radacctId, reason: 'admin', requestedBy: 'u1' }));
      expect(first).toMatch(/^[0-9a-f-]{36}$/);
      expect(await db.$transaction((tx) => enqueueDisconnectForSession(tx, { radacctId, reason: 'admin', requestedBy: 'u1' }))).toBeNull();
    });

    it('queues a speed change for every session online on a plan', async () => {
      await device();
      await voucher('AAA');
      await voucher('BBB');
      await session('AAA', { id: 's1' });
      await session('BBB', { id: 's2', open: false });
      expect(await db.$transaction((tx) => enqueueLimitChange(tx, planId, { rateLimit: '256k/1024k' }, 'plan-changed', 'u1'))).toBe(1);
      expect((await commands())[0]).toMatchObject({ kind: 'SET_LIMITS', username: 'AAA', payload: { rateLimit: '256k/1024k' } });
    });
  });

  describe('delivery', () => {
    it('asks the device to disconnect the session, signed with its secret, and records success', async () => {
      await device();
      await session('AAA', { id: 's1' });
      await db.$transaction((tx) => enqueueDisconnects(tx, ['AAA'], 'voucher-expired', 'system'));
      nas = await FakeNas.start(SECRET);
      expect(await run()).toMatchObject({ claimed: 1, acked: 1 });
      const req = nas.requests[0];
      expect(req.code).toBe(40);
      expect(req.signedCorrectly).toBe(true);
      expect(req.attrs.get(ATTR_TYPE.userName)?.[0].toString()).toBe('AAA');
      expect(req.attrs.get(ATTR_TYPE.acctSessionId)?.[0].toString()).toBe('s1');
      expect((await commands())[0]).toMatchObject({ status: 'ACKED', attempts: 1, lastError: null });
      expect((await commands())[0].finishedAt).not.toBeNull();
    });

    it('changes a live session’s speed with a CoA carrying the new rate limit', async () => {
      await device();
      await voucher('AAA');
      await session('AAA', { id: 's1' });
      await db.$transaction((tx) => enqueueLimitChange(tx, planId, { rateLimit: '256k/1024k' }, 'plan-changed', 'u1'));
      nas = await FakeNas.start(SECRET);
      expect(await run()).toMatchObject({ acked: 1 });
      const req = nas.requests[0];
      expect(req.code).toBe(43);
      expect(req.signedCorrectly).toBe(true);
      const limit = req.vendor.find(([v, t]) => v === MIKROTIK_VENDOR && t === MIKROTIK_RATE_LIMIT);
      expect(limit?.[2].toString()).toBe('256k/1024k');
    });

    it('treats "no such session" as done, and other refusals as refused', async () => {
      await device();
      await session('AAA', { id: 'gone-one' });
      await session('BBB', { id: 'refused-one' });
      await db.$transaction((tx) => enqueueDisconnects(tx, ['AAA', 'BBB'], 'voucher-expired', 'system'));
      nas = await FakeNas.start(SECRET, (r) => ({ nak: r.attrs.get(ATTR_TYPE.userName)![0].toString() === 'AAA' ? 503 : 501 }));
      expect(await run()).toMatchObject({ gone: 1, rejected: 1, retrying: 0 });
      const byName = Object.fromEntries((await commands()).map((c) => [c.username, c]));
      expect(byName.AAA).toMatchObject({ status: 'GONE' });
      expect(byName.BBB).toMatchObject({ status: 'REJECTED', lastError: expect.stringContaining('501') });
    });

    it('sends nothing for a session that ended while the command waited', async () => {
      await device();
      const id = await session('AAA', { id: 's1' });
      await db.$transaction((tx) => enqueueDisconnects(tx, ['AAA'], 'voucher-expired', 'system'));
      await db.$executeRawUnsafe(`UPDATE radacct SET acctstoptime = now() WHERE acctsessionid = $1`, id);
      nas = await FakeNas.start(SECRET);
      expect(await run()).toMatchObject({ gone: 1 });
      expect(nas.requests).toHaveLength(0);
    });

    it('retries a silent device later, with a delay, and gives up after the limit', async () => {
      await device();
      await session('AAA', { id: 's1' });
      await db.$transaction((tx) => enqueueDisconnects(tx, ['AAA'], 'voucher-expired', 'system'));
      nas = await FakeNas.start(SECRET, () => 'silent');
      expect(await run({ maxAttempts: 3 })).toMatchObject({ retrying: 1, failed: 0 });
      let c = (await commands())[0];
      expect(c).toMatchObject({ status: 'PENDING', attempts: 1, lastError: expect.stringContaining('No reply') });
      expect(c.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 20_000); // not tried again at once
      expect(await run({ maxAttempts: 3 })).toMatchObject({ claimed: 0 });

      for (const expected of [2, 3]) {
        await db.sessionCommand.updateMany({ data: { nextAttemptAt: new Date(Date.now() - 1000) } });
        const r = await run({ maxAttempts: 3 });
        c = (await commands())[0];
        expect(c.attempts).toBe(expected);
        if (expected === 3) expect(r.failed).toBe(1);
      }
      expect(c).toMatchObject({ status: 'FAILED', lastError: expect.stringContaining('gave up after 3 tries') });
    });

    it('does not believe a reply signed with the wrong secret', async () => {
      await device();
      await session('AAA', { id: 's1' });
      await db.$transaction((tx) => enqueueDisconnects(tx, ['AAA'], 'voucher-expired', 'system'));
      nas = await FakeNas.start(SECRET, () => 'wrong-secret');
      expect(await run()).toMatchObject({ acked: 0, retrying: 1 });
      expect((await commands())[0].lastError).toContain('authenticator');
    });

    it('fails a command whose device is gone, without sending anything', async () => {
      const d = await device();
      await session('AAA', { id: 's1' });
      await db.$transaction((tx) => enqueueDisconnects(tx, ['AAA'], 'voucher-expired', 'system'));
      await db.nasDevice.update({ where: { id: d.id }, data: { isActive: false } });
      nas = await FakeNas.start(SECRET);
      expect(await run()).toMatchObject({ failed: 1 });
      expect(nas.requests).toHaveLength(0);
      expect((await commands())[0].lastError).toContain('No active device');
    });

    it('takes back a command whose worker died, but not one that was claimed a moment ago', async () => {
      await device();
      await session('AAA', { id: 's1' });
      await db.$transaction((tx) => enqueueDisconnects(tx, ['AAA'], 'voucher-expired', 'system'));
      await db.sessionCommand.updateMany({ data: { status: 'CLAIMED', claimedAt: new Date() } });
      nas = await FakeNas.start(SECRET);
      expect(await run()).toMatchObject({ claimed: 0 });
      await db.sessionCommand.updateMany({ data: { claimedAt: new Date(Date.now() - 600_000) } });
      expect(await run()).toMatchObject({ claimed: 1, acked: 1 });
    });

    it('two workers at once deliver each command once', async () => {
      await device();
      for (let i = 0; i < 6; i++) await session(`U${i}`, { id: `s${i}` });
      await db.$transaction((tx) => enqueueDisconnects(tx, ['U0', 'U1', 'U2', 'U3', 'U4', 'U5'], 'voucher-expired', 'system'));
      nas = await FakeNas.start(SECRET);
      const [a, b] = await Promise.all([run({ batchSize: 3 }), run({ batchSize: 3 })]);
      expect(a.acked + b.acked).toBe(6);
      expect(nas.requests).toHaveLength(6);
      expect(new Set(nas.requests.map((r) => r.attrs.get(ATTR_TYPE.acctSessionId)![0].toString())).size).toBe(6);
    });
  });

  describe('disconnectSession', () => {
    it('reports a refusal from a device that is not the one asked', async () => {
      nas = await FakeNas.start(SECRET, () => ({ nak: 503 }));
      const out = await disconnectSession('127.0.0.1', SECRET, { username: 'AAA', sessionId: 's1' }, { port: nas.port, timeoutMs: 400 });
      expect(out).toEqual({ result: 'gone', errorCause: 503 });
    });
  });
});
