import { execSync } from 'node:child_process';
import { DatabaseService, PrismaClient } from '@app/database';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UsageRollupService } from './usage-rollup.service.js';

// Needs a real Postgres: TEST_DATABASE_URL=postgresql://postgres:pw@pg:5432/radius_test
const PG = process.env.TEST_DATABASE_URL;
const DB_NAME = 'radius_rollup_job_test';

describe.skipIf(!PG)('UsageRollupService', () => {
  let admin: PrismaClient;
  let db: DatabaseService;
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
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect();
    await admin?.$disconnect();
    process.env = saved;
  });

  it('rolls up from the oldest partition using the settings in the environment', async () => {
    await db.$executeRawUnsafe(
      `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctstoptime, acctsessiontime)
       VALUES ('a','a','CODE1','10.200.1.2', now() - interval '2 days', now() - interval '2 days' + interval '1 minute', 60)`,
    );
    process.env.USAGE_ROLLUP_EARLIEST_DAY = new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10);
    const r = await new UsageRollupService(db).run();
    expect(r.skipped).toBe(false);
    expect(r.days.length).toBeGreaterThanOrEqual(5);
    expect(r.sourceRows).toBe(1);
    expect(await db.usageDaily.count()).toBe(1);
    expect(await db.usageRollupState.count()).toBe(r.days.length);
  });

  it('fails on bad settings instead of guessing', async () => {
    process.env.USAGE_ROLLUP_LOOKBACK_DAYS = '0';
    await expect(new UsageRollupService(db).run()).rejects.toThrow('USAGE_ROLLUP_LOOKBACK_DAYS');
    delete process.env.USAGE_ROLLUP_LOOKBACK_DAYS;
  });
});
