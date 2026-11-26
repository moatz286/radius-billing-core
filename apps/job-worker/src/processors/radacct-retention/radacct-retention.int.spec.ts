import { execSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseService, PrismaClient } from '@app/database';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { RadacctRetentionService, RetentionAlert } from './radacct-retention.service.js';

// Needs a real Postgres: TEST_DATABASE_URL=postgresql://postgres:pw@pg:5432/radius_test
const PG = process.env.TEST_DATABASE_URL;
const DB_NAME = 'radius_retention_job_test';

describe.skipIf(!PG)('RadacctRetentionService', () => {
  let admin: PrismaClient;
  let db: DatabaseService;
  let dir: string;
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
    dir = await mkdtemp(join(tmpdir(), 'retention-job-'));
  }, 180_000);

  afterEach(async () => {
    await db.$executeRawUnsafe('DROP TABLE IF EXISTS radacct_p202401');
    await db.$executeRawUnsafe('TRUNCATE radacct_archive, usage_rollup_state');
    for (const k of Object.keys(process.env)) if (k.startsWith('RADACCT_')) delete process.env[k];
  });

  afterAll(async () => {
    await db?.$disconnect();
    await admin?.$disconnect();
    process.env = saved;
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function oldPartition(withRollup: boolean) {
    await db.$executeRawUnsafe(
      `CREATE TABLE radacct_p202401 PARTITION OF radacct FOR VALUES FROM ('2023-12-31 22:00:00+00') TO ('2024-01-31 22:00:00+00')`,
    );
    await db.$executeRawUnsafe(
      `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime)
       VALUES ('a','a','CODE1','10.200.1.2','2024-01-05 10:00+00'), ('b','b','CODE2','10.200.1.2','2024-01-05 11:00+00')`,
    );
    if (withRollup) {
      await db.$executeRawUnsafe(
        `INSERT INTO usage_rollup_state (day, source_rows)
         SELECT d::date, CASE WHEN d::date = '2024-01-05' THEN 2 ELSE 0 END
         FROM generate_series('2024-01-01'::date, '2024-01-31'::date, interval '1 day') d`,
      );
    }
  }

  it('does nothing when switched off', async () => {
    process.env.RADACCT_RETENTION_MODE = 'off';
    expect(await new RadacctRetentionService(db).run()).toBeNull();
  });

  it('by default only reports: nothing is detached or deleted', async () => {
    await oldPartition(true);
    const r = await new RadacctRetentionService(db).run();
    expect(r).toMatchObject({ mode: 'dry-run', candidates: ['radacct_p202401'], detached: [], dropped: [] });
    expect(await db.radacctArchive.count()).toBe(0);
  });

  it('fails the job with an alert, and keeps the data, when the rollup does not cover a partition', async () => {
    await oldPartition(false);
    process.env.RADACCT_RETENTION_MODE = 'drop';
    process.env.RADACCT_ARCHIVE_DIR = dir;
    const err = await new RadacctRetentionService(db).run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RetentionAlert);
    expect((err as RetentionAlert).alerts[0]).toContain('radacct_p202401 is past retention but blocked');
    expect(await db.radacctArchive.count()).toBe(0);
  });

  it('archives, verifies and drops an old partition end to end', async () => {
    await oldPartition(true);
    process.env.RADACCT_RETENTION_MODE = 'drop';
    process.env.RADACCT_ARCHIVE_DIR = dir;
    const r = await new RadacctRetentionService(db).run();
    expect(r?.dropped).toEqual(['radacct_p202401']);
    const row = await db.radacctArchive.findUniqueOrThrow({ where: { partitionName: 'radacct_p202401' } });
    expect(row).toMatchObject({ state: 'DROPPED', rowCount: 2n });
    expect(row.archiveUri).toContain('radacct_p202401.csv.gz');
  });
});
