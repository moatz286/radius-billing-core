import { execSync } from 'node:child_process';
import { CryptoService } from '@app/crypto';
import { DatabaseService, PrismaClient } from '@app/database';
import { FakeRouterOs } from '@app/mikrotik/fake-routeros.js';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeviceProbeService } from './device-probe.service.js';

const PG = process.env.TEST_DATABASE_URL;
const DB_NAME = 'radius_probe_test';

describe.skipIf(!PG)('DeviceProbeService', () => {
  let admin: PrismaClient;
  let db: DatabaseService;
  let crypto: CryptoService;
  let tenantId: string;
  let up: FakeRouterOs;
  let quiet: FakeRouterOs;
  const saved = { ...process.env };

  beforeAll(async () => {
    admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: PG }) });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE ${DB_NAME}`);
    const u = new URL(PG!);
    u.pathname = `/${DB_NAME}`;
    process.env.DATABASE_URL = u.toString();
    process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 5).toString('base64');
    process.env.ROUTEROS_TLS = 'false';
    process.env.PROBE_TIMEOUT_MS = '500';
    execSync('npx prisma migrate deploy', { env: process.env, stdio: 'pipe' });
    db = new DatabaseService();
    crypto = new CryptoService();
    tenantId = (await db.tenant.create({ data: { slug: 'probe', name: 'Probe' } })).id;
    up = await FakeRouterOs.start({ user: 'api', password: 'secret-pass' });
    quiet = await FakeRouterOs.start({ user: 'api', password: 'secret-pass', silentAfterLogin: true });
  }, 180_000);

  afterAll(async () => {
    await up?.stop();
    await quiet?.stop();
    await db?.$disconnect();
    await admin?.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin?.$disconnect();
    process.env = saved;
  });

  const device = (n: number, port: number, over: Record<string, unknown> = {}) =>
    db.nasDevice.create({
      data: { tenantId, nasname: `127.0.0.${n}`, tunnelIp: '127.0.0.1', shortname: `r${n}`, secret: 's', wgPublicKey: `k${n}`, apiUser: 'api', apiPassEnc: crypto.encrypt('secret-pass'), apiPort: port, ...over },
    });
  const reload = (id: number) => db.nasDevice.findUniqueOrThrow({ where: { id } });

  it('does not wait on a router whose tunnel the hub says is down', async () => {
    const d = await device(10, quiet.port, { wgCheckedAt: new Date(), wgHandshakeAt: new Date(Date.now() - 3_600_000) });
    const at = Date.now();
    expect(await new DeviceProbeService(db, crypto).probeOnce()).toMatchObject({ ok: 0, failed: 1 });
    expect(Date.now() - at).toBeLessThan(400); // the timeout is 500 ms
    expect(await reload(d.id)).toMatchObject({ probeOk: false, probeError: 'The tunnel is down' });
    // An old report says nothing, so the router is tried.
    await db.nasDevice.update({ where: { id: d.id }, data: { wgCheckedAt: new Date(Date.now() - 3_600_000), apiPort: up.port } });
    expect(await new DeviceProbeService(db, crypto).probeOnce()).toMatchObject({ ok: 1, failed: 0 });
    await db.nasDevice.delete({ where: { id: d.id } });
  });

  it('records what a reachable router reports, and marks it seen', async () => {
    const d = await device(11, up.port);
    const report = await new DeviceProbeService(db, crypto).probeOnce();
    expect(report).toMatchObject({ ok: 1, failed: 0, skipped: false });
    expect(await reload(d.id)).toMatchObject({ probeOk: true, probeError: null, rosVersion: '7.15.2 (stable)', boardName: 'hAP ax2', uptimeSeconds: 788_645, cpuLoad: 7 });
    expect((await reload(d.id)).lastSeenAt).not.toBeNull();
    await db.nasDevice.delete({ where: { id: d.id } });
  });

  it('records a wrong password, a dead port and a silent router as failures, without the password, and keeps lastSeenAt', async () => {
    const seen = new Date('2026-11-20T00:00:00Z');
    const bad = await device(12, up.port, { apiPassEnc: crypto.encrypt('wrong-pass'), lastSeenAt: seen });
    const dead = await (async () => { const f = await FakeRouterOs.start({ user: 'a', password: 'b' }); const p = f.port; await f.stop(); return device(13, p); })();
    const silent = await device(14, quiet.port);
    const report = await new DeviceProbeService(db, crypto).probeOnce();
    expect(report).toMatchObject({ probed: 3, ok: 0, failed: 3 });
    const [b, d, s] = await Promise.all([reload(bad.id), reload(dead.id), reload(silent.id)]);
    expect(b).toMatchObject({ probeOk: false, probeError: 'The router refused the login' });
    expect(b.lastSeenAt).toEqual(seen);
    expect(d.probeOk).toBe(false);
    expect(s.probeError).toContain('No answer');
    for (const row of [b, d, s]) expect(JSON.stringify(row)).not.toMatch(/wrong-pass|secret-pass/);
    await db.nasDevice.deleteMany({ where: { id: { in: [bad.id, dead.id, silent.id] } } });
  });

  it('skips inactive devices and devices with no credentials', async () => {
    await device(15, up.port, { isActive: false });
    await device(16, up.port, { apiUser: null, apiPassEnc: null });
    expect(await new DeviceProbeService(db, crypto).probeOnce()).toMatchObject({ probed: 0, skipped: false });
    await db.nasDevice.deleteMany({ where: { shortname: { in: ['r15', 'r16'] } } });
  });

  it('a password that cannot be decrypted fails that device only', async () => {
    const broken = await device(17, up.port, { apiPassEnc: 'v1:garbage:garbage:garbage' });
    const ok = await device(18, up.port);
    expect(await new DeviceProbeService(db, crypto).probeOnce()).toMatchObject({ probed: 2, ok: 1, failed: 1 });
    expect((await reload(broken.id)).probeOk).toBe(false);
    expect((await reload(ok.id)).probeOk).toBe(true);
  });

  it('does nothing, and says so, when passwords cannot be read at all', async () => {
    const key = process.env.SECRET_ENCRYPTION_KEY;
    delete process.env.SECRET_ENCRYPTION_KEY;
    expect(await new DeviceProbeService(db, new CryptoService()).probeOnce()).toMatchObject({ skipped: true, probed: 0 });
    process.env.SECRET_ENCRYPTION_KEY = key;
  });
});
