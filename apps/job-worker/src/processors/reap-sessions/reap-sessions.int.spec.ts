import { execSync } from 'node:child_process';
import { DatabaseService, PrismaClient } from '@app/database';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReapAlert, ReapSessionsService } from './reap-sessions.service.js';

// Needs a real Postgres: TEST_DATABASE_URL=postgresql://postgres:pw@pg:5432/radius_test
const PG = process.env.TEST_DATABASE_URL;
const DB_NAME = 'radius_reap_job_test';

describe.skipIf(!PG)('ReapSessionsService', () => {
  let admin: PrismaClient;
  let db: DatabaseService;
  const saved = { ...process.env };

  const addSessions = (n: number, silentMinutes: number) =>
    db.$executeRawUnsafe(
      `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime, acctsessiontime)
       SELECT 's'||g||'-'||$1, 's'||g||'-'||$1, 'CODE'||g, '10.200.1.7', now() - interval '6 hours',
              now() - ($1 || ' minutes')::interval, 100
       FROM generate_series(1, $2) g`,
      String(silentMinutes), n,
    );
  const open = async () => (await db.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM radacct WHERE acctstoptime IS NULL`))[0].n;

  beforeAll(async () => {
    admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: PG }) });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE ${DB_NAME}`);
    const u = new URL(PG!);
    u.pathname = `/${DB_NAME}`;
    process.env.DATABASE_URL = u.toString();
    execSync('npx prisma migrate deploy', { env: process.env, stdio: 'pipe' });
    db = new DatabaseService();
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect();
    await admin?.$disconnect();
    process.env = saved;
  });

  it('does nothing when switched off', async () => {
    process.env.REAP_MODE = 'off';
    expect(await new ReapSessionsService(db).run()).toBeNull();
    delete process.env.REAP_MODE;
  });

  it('closes silent sessions with the default settings and leaves live ones', async () => {
    await addSessions(3, 60); // silent for an hour
    await addSessions(2, 5); // heard from five minutes ago
    expect(await open()).toBe(5);
    const r = await new ReapSessionsService(db).run();
    expect(r?.reaped).toBe(3);
    expect(await open()).toBe(2);
  });

  it('raises an alert, once the work is done, when many sessions were lost at once', async () => {
    process.env.REAP_ALERT_THRESHOLD = '4';
    await addSessions(6, 90);
    const err = await new ReapSessionsService(db).run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReapAlert);
    expect((err as ReapAlert).alerts[0]).toContain('10.200.1.7 (6)');
    expect(await open()).toBe(2); // the six were closed regardless
    delete process.env.REAP_ALERT_THRESHOLD;
  });

  it('dry-run only reports', async () => {
    process.env.REAP_MODE = 'dry-run';
    await addSessions(3, 90);
    const r = await new ReapSessionsService(db).run();
    expect(r).toMatchObject({ dryRun: true, reaped: 3 });
    expect(await open()).toBe(5);
    delete process.env.REAP_MODE;
  });

  it('refuses to run on bad settings', async () => {
    process.env.REAP_STALE_AFTER_MINUTES = '2';
    await expect(new ReapSessionsService(db).run()).rejects.toThrow('REAP_STALE_AFTER_MINUTES');
    delete process.env.REAP_STALE_AFTER_MINUTES;
  });
});
