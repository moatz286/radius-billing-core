import { execSync } from 'node:child_process';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import type { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient, ensureRadacctPartitions } from '@app/database';
import { PARTITION_UPKEEP_SCHEDULER_ID, QUEUES, redisConnection } from '@app/queue';
import { PARTITION_UPKEEP_CRON } from './partition-upkeep.scheduler.js';
import { PartitionUpkeepAlert, PartitionUpkeepService } from './partition-upkeep.service.js';
import { PartitionUpkeepModule } from './partition-upkeep.module.js';

// Needs real services. Skipped unless both are set, e.g. inside docker:
//   TEST_DATABASE_URL=postgresql://postgres:pw@pg:5432/radius_test
//   TEST_REDIS_URL=redis://redis:6379
const PG = process.env.TEST_DATABASE_URL;
const REDIS = process.env.TEST_REDIS_URL;
const DB_NAME = 'radius_upkeep_test';

const withDb = (url: string, name: string) => {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
};

describe.skipIf(!PG || !REDIS)('radacct partition upkeep', () => {
  let db: PrismaClient;
  let upkeepUrl: string;

  const monthlyPartitions = async () =>
    (
      await db.$queryRaw<{ relname: string }[]>`
        SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
        WHERE i.inhparent = 'radacct'::regclass AND c.relname ~ '^radacct_p[0-9]{6}$'
        ORDER BY 1`
    ).map((r) => r.relname);

  const dropNewestPartitions = async (n: number) => {
    for (const name of (await monthlyPartitions()).slice(-n)) {
      await db.$executeRawUnsafe(`DROP TABLE "${name}"`);
    }
  };

  beforeAll(async () => {
    // Its own database, so dropping partitions cannot disturb other test files.
    const admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: PG }) });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE ${DB_NAME}`);
    await admin.$disconnect();
    upkeepUrl = withDb(PG!, DB_NAME);
    execSync('npx prisma migrate deploy', {
      env: { ...process.env, DATABASE_URL: upkeepUrl },
      stdio: 'pipe',
    });
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: upkeepUrl }) });
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  describe('ensureRadacctPartitions', () => {
    it('is a no-op on a freshly migrated database', async () => {
      const r = await ensureRadacctPartitions(db, { monthsAhead: 3 });
      expect(r).toMatchObject({ skipped: false, created: 0, monthsAhead: 3, defaultRows: 0 });
    });

    it('recreates partitions that are missing', async () => {
      await dropNewestPartitions(3);
      const before = await ensureRadacctPartitions(db, { monthsAhead: 0 });
      expect(before.monthsAhead).toBeLessThan(3);
      const r = await ensureRadacctPartitions(db, { monthsAhead: 3 });
      expect(r.created).toBe(3);
      expect(r.monthsAhead).toBe(3);
    });

    it('makes concurrent runs safe: nothing fails and each partition is created once', async () => {
      await dropNewestPartitions(3);
      const runs = await Promise.all([1, 2, 3, 4].map(() => ensureRadacctPartitions(db, { monthsAhead: 3 })));
      expect(runs.reduce((sum, r) => sum + r.created, 0)).toBe(3);
      expect((await ensureRadacctPartitions(db, { monthsAhead: 3 })).monthsAhead).toBe(3);
    });

    it('starts every monthly partition at Khartoum midnight', async () => {
      const rows = await db.$queryRaw<{ name: string; lower_local: string }[]>`
        SELECT c.relname AS name,
               to_char((regexp_match(pg_get_expr(c.relpartbound, c.oid), 'FROM \\(''([^'']+)''\\)'))[1]::timestamptz
                       AT TIME ZONE 'Africa/Khartoum', 'YYYY-MM-DD HH24:MI:SS') AS lower_local
        FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
        WHERE i.inhparent = 'radacct'::regclass AND c.relname ~ '^radacct_p[0-9]{6}$'`;
      expect(rows.length).toBeGreaterThanOrEqual(4);
      for (const r of rows) {
        // The name is the Khartoum month: p202612 starts 2026-12-01 00:00:00 in Khartoum.
        expect(r.lower_local).toBe(`${r.name.slice(9, 13)}-${r.name.slice(13, 15)}-01 00:00:00`);
      }
    });

    it('rejects a nonsense monthsAhead', async () => {
      await expect(ensureRadacctPartitions(db, { monthsAhead: -1 })).rejects.toThrow(RangeError);
      await expect(ensureRadacctPartitions(db, { monthsAhead: 99 })).rejects.toThrow(RangeError);
    });
  });

  describe('PartitionUpkeepService', () => {
    const strayRow = () =>
      db.$executeRaw`
        INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime)
        VALUES ('stray', 'stray', 'CODESTRAY', '10.200.1.2', now() + interval '10 years')`;
    const clearStray = () => db.$executeRaw`DELETE FROM radacct WHERE acctsessionid = 'stray'`;

    it('fails with an alert when rows landed in the default partition', async () => {
      await strayRow();
      const svc = new PartitionUpkeepService(db as never);
      const err = await svc.run(3).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PartitionUpkeepAlert);
      expect((err as PartitionUpkeepAlert).alerts[0]).toContain('radacct_default');
      expect((err as PartitionUpkeepAlert).result.defaultRows).toBe(1);
      await clearStray();
    });

    it('passes again once the stray row is gone', async () => {
      const svc = new PartitionUpkeepService(db as never);
      await expect(svc.run(3)).resolves.toMatchObject({ defaultRows: 0, monthsAhead: 3 });
    });
  });

  describe('as a BullMQ job', () => {
    let app: INestApplication;
    let queue: Queue;

    const waitFor = async (check: () => Promise<boolean>, what: string) => {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error(`Timed out waiting for ${what}`);
    };

    const boot = async () => {
      process.env.DATABASE_URL = upkeepUrl; // read by DatabaseService
      const mod = await Test.createTestingModule({
        imports: [
          BullModule.forRoot({ connection: redisConnection(REDIS) }),
          PartitionUpkeepModule,
        ],
      }).compile();
      app = mod.createNestApplication();
      await app.init(); // runs the scheduler's onApplicationBootstrap
      queue = app.get<Queue>(getQueueToken(QUEUES.PARTITION_UPKEEP));
    };

    afterAll(async () => {
      await queue?.obliterate({ force: true });
      await app?.close();
    });

    it('registers the daily schedule and runs a startup job that restores missing partitions', async () => {
      await dropNewestPartitions(3);
      await boot();
      await waitFor(async () => (await queue.getJobCounts('completed')).completed >= 1, 'the startup job');

      const schedulers = await queue.getJobSchedulers();
      const s = schedulers.find((x) => x.key === PARTITION_UPKEEP_SCHEDULER_ID);
      expect(s?.pattern).toBe(PARTITION_UPKEEP_CRON);
      expect(s?.tz).toBe('Africa/Khartoum');

      const [done] = await queue.getJobs(['completed']);
      expect(done.returnvalue).toMatchObject({ created: 3, monthsAhead: 3, defaultRows: 0 });
    }, 60_000);

    it('fails the job, once and without retries, when the table is unhealthy', async () => {
      await db.$executeRaw`
        INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime)
        VALUES ('stray', 'stray', 'CODESTRAY', '10.200.1.2', now() + interval '10 years')`;
      const job = await queue.add('manual', { monthsAhead: 3 }, { attempts: 3 });
      await waitFor(async () => (await job.getState()) === 'failed', 'the failing job');
      const failed = await queue.getJob(job.id!);
      expect(failed?.failedReason).toContain('radacct_default');
      expect(failed?.attemptsMade).toBe(1); // UnrecoverableError: not retried
      await db.$executeRaw`DELETE FROM radacct WHERE acctsessionid = 'stray'`;
    }, 60_000);
  });
});
