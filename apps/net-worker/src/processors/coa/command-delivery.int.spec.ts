import { execSync } from 'node:child_process';
import { DatabaseService, PrismaClient } from '@app/database';
import { enqueueDisconnects } from '@app/radius';
import { FakeNas } from '@app/radius/fake-nas.js';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CommandDeliveryService } from './command-delivery.service.js';

// Needs a real Postgres: TEST_DATABASE_URL=postgresql://postgres:pw@pg:5432/radius_test
const PG = process.env.TEST_DATABASE_URL;
const DB_NAME = 'radius_networker_test';
const SECRET = 'device-shared-secret';

describe.skipIf(!PG)('CommandDeliveryService', () => {
  let admin: PrismaClient;
  let db: DatabaseService;
  let nas: FakeNas;
  let tenantId: string;
  const saved = { ...process.env };

  beforeAll(async () => {
    admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: PG }) });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE ${DB_NAME}`);
    const u = new URL(PG!);
    u.pathname = `/${DB_NAME}`;
    process.env.DATABASE_URL = u.toString();
    execSync('npx prisma migrate deploy', { env: process.env, stdio: 'pipe' });
    db = new DatabaseService();
    tenantId = (await db.tenant.create({ data: { slug: 'nw', name: 'NW' } })).id;
    await db.nasDevice.create({ data: { tenantId, nasname: '127.0.0.1', tunnelIp: '127.0.0.1', shortname: 'fake', secret: SECRET, wgPublicKey: 'k1' } });
    nas = await FakeNas.start(SECRET);
    process.env.COA_PORT = String(nas.port);
    process.env.COA_TIMEOUT_MS = '500';
  }, 180_000);

  afterAll(async () => {
    await nas?.close();
    await db?.$disconnect();
    await admin?.$disconnect();
    process.env = saved;
  });

  const openSession = (name: string) =>
    db.$executeRawUnsafe(
      `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime) VALUES ($1,$1,$2,'127.0.0.1', now())`,
      `s-${name}`, name,
    );

  it('delivers what is due in one pass', async () => {
    await openSession('ONE');
    await db.$transaction((tx) => enqueueDisconnects(tx, ['ONE'], 'voucher-expired', 'system'));
    const report = await new CommandDeliveryService(db).deliverOnce();
    expect(report).toMatchObject({ claimed: 1, acked: 1 });
    expect(nas.requests.at(-1)?.signedCorrectly).toBe(true);
  });

  it('keeps running on its own: an expired voucher’s live session is disconnected within a poll or two', async () => {
    process.env.NET_WORKER_POLL_MS = '250';
    const service = new CommandDeliveryService(db);
    const seen = nas.requests.length;
    service.onApplicationBootstrap();
    await openSession('TWO');
    await db.$transaction((tx) => enqueueDisconnects(tx, ['TWO'], 'voucher-expired', 'system'));
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && (await db.sessionCommand.count({ where: { username: 'TWO', status: 'ACKED' } })) === 0) {
      await new Promise((r) => setTimeout(r, 100));
    }
    await service.onModuleDestroy(); // stops cleanly, finishing any batch in hand
    expect(await db.sessionCommand.count({ where: { username: 'TWO', status: 'ACKED' } })).toBe(1);
    expect(nas.requests.length).toBe(seen + 1);
    delete process.env.NET_WORKER_POLL_MS;
  });

  it('stops polling after shutdown', async () => {
    process.env.NET_WORKER_POLL_MS = '250';
    const service = new CommandDeliveryService(db);
    service.onApplicationBootstrap();
    await service.onModuleDestroy();
    await openSession('THREE');
    await db.$transaction((tx) => enqueueDisconnects(tx, ['THREE'], 'voucher-expired', 'system'));
    await new Promise((r) => setTimeout(r, 900));
    expect(await db.sessionCommand.count({ where: { username: 'THREE', status: 'PENDING' } })).toBe(1);
    delete process.env.NET_WORKER_POLL_MS;
  });

  it('refuses bad settings at startup instead of guessing', () => {
    process.env.NET_WORKER_POLL_MS = '5';
    expect(() => new CommandDeliveryService(db).onApplicationBootstrap()).toThrow('NET_WORKER_POLL_MS');
    delete process.env.NET_WORKER_POLL_MS;
  });
});
