import { execSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalDirArchiveStore } from '@app/archive';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from './generated/client.js';
import { runRadacctRetention } from './radacct-retention.js';
import { addDays, runUsageRollup, type RollupOptions } from './usage-rollup.js';

// Needs a real Postgres: TEST_DATABASE_URL=postgresql://postgres:pw@pg:5432/radius_test
const PG = process.env.TEST_DATABASE_URL;
const DB_NAME = 'radius_rollup_test';

describe('addDays', () => {
  it('moves across month and year boundaries', () => {
    expect(addDays('2024-01-31', 1)).toBe('2024-02-01');
    expect(addDays('2024-03-01', -1)).toBe('2024-02-29'); // leap year
    expect(addDays('2025-01-01', -1)).toBe('2024-12-31');
  });
});

describe.skipIf(!PG)('usage rollup', () => {
  let db: PrismaClient;
  let url: string;
  let seq = 0;

  const connect = async () => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    return c;
  };
  const NOW = new Date('2024-01-10T05:00:00Z'); // yesterday = 2024-01-09
  const rollup = (o: RollupOptions = {}) =>
    runUsageRollup({ db, connect }, { now: NOW, earliestDay: '2024-01-01', ...o });

  async function session(o: {
    start: string; user?: string | null; nas?: string; secs?: number | null;
    inb?: number | null; outb?: number | null; open?: boolean;
  }) {
    seq++;
    await db.$executeRawUnsafe(
      `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctstoptime,
                            acctsessiontime, acctinputoctets, acctoutputoctets)
       VALUES ($1, $2, $3, $4::inet, $5::timestamptz, $6, $7, $8, $9)`,
      `s${seq}`, `u${seq}`, o.user === undefined ? 'CODE1' : o.user, o.nas ?? '10.200.1.2', o.start,
      o.open ? null : new Date(Date.parse(o.start) + 1000),
      o.secs === undefined ? 60 : o.secs, // null is a real value here: a missing counter
      o.inb === undefined ? 0 : o.inb,
      o.outb === undefined ? 0 : o.outb,
    );
    return `u${seq}`;
  }
  const usage = (day: string) =>
    db.$queryRawUnsafe<{ username: string; nas: string; sessions: number; secs: string; inb: string; outb: string }[]>(
      `SELECT username, host(nasipaddress) AS nas, sessions, session_seconds::text AS secs,
              input_octets::text AS inb, output_octets::text AS outb
       FROM usage_daily WHERE day = $1::date ORDER BY username, nasipaddress`, day);
  const state = async (day: string) =>
    (await db.$queryRawUnsafe<{ source_rows: string }[]>(`SELECT source_rows::text FROM usage_rollup_state WHERE day = $1::date`, day))[0]?.source_rows;

  beforeAll(async () => {
    const admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: PG }) });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE ${DB_NAME}`);
    await admin.$disconnect();
    const u = new URL(PG!);
    u.pathname = `/${DB_NAME}`;
    url = u.toString();
    execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  beforeEach(async () => {
    const old = await db.$queryRaw<{ relname: string }[]>`
      SELECT relname FROM pg_class WHERE relname ~ '^radacct_p(20[0-1][0-9]|202[0-4])[0-9]{2}$'`;
    for (const { relname } of old) await db.$executeRawUnsafe(`DROP TABLE IF EXISTS "${relname}"`);
    await db.$executeRawUnsafe('TRUNCATE radacct, usage_daily, usage_rollup_state, radacct_archive');
    await db.$executeRawUnsafe(
      // January in Khartoum: from Khartoum midnight on Jan 1 (22:00 UTC on Dec 31).
      `CREATE TABLE radacct_p202401 PARTITION OF radacct FOR VALUES FROM ('2023-12-31 22:00:00+00') TO ('2024-01-31 22:00:00+00')`,
    );
  });

  it('totals sessions per user and NAS for a day', async () => {
    await session({ start: '2024-01-05T10:00:00Z', secs: 100, inb: 1000, outb: 2000 });
    await session({ start: '2024-01-05T11:00:00Z', secs: 50, inb: 10, outb: 20 });
    await session({ start: '2024-01-05T12:00:00Z', nas: '10.200.1.3', secs: 7, inb: 1, outb: 2 });
    await session({ start: '2024-01-05T13:00:00Z', user: 'CODE2', secs: 5, inb: 3, outb: 4 });
    await rollup();
    expect(await usage('2024-01-05')).toEqual([
      { username: 'CODE1', nas: '10.200.1.2', sessions: 2, secs: '150', inb: '1010', outb: '2020' },
      { username: 'CODE1', nas: '10.200.1.3', sessions: 1, secs: '7', inb: '1', outb: '2' },
      { username: 'CODE2', nas: '10.200.1.2', sessions: 1, secs: '5', inb: '3', outb: '4' },
    ]);
    expect(await state('2024-01-05')).toBe('4');
  });

  it('counts a row with no username, and sessions with missing counters, without losing rows', async () => {
    await session({ start: '2024-01-05T10:00:00Z', user: null, secs: null, inb: null, outb: null });
    await session({ start: '2024-01-05T10:30:00Z', open: true, secs: null });
    await rollup();
    expect(await state('2024-01-05')).toBe('2');
    const rows = await usage('2024-01-05');
    expect(rows.map((r) => [r.username, r.sessions])).toEqual([['', 1], ['CODE1', 1]]);
    expect(rows[0]).toMatchObject({ secs: '0', inb: '0', outb: '0' });
  });

  it('assigns a session to the Khartoum day it started, even when it ends on the next', async () => {
    // Khartoum midnight is 22:00 UTC the evening before.
    await session({ start: '2024-01-05T21:59:59Z', secs: 7200, inb: 5 }); // 23:59:59 on Jan 5 in Khartoum
    await session({ start: '2024-01-05T22:00:00Z', secs: 1, inb: 9 }); // 00:00:00 on Jan 6 in Khartoum
    await rollup();
    expect((await usage('2024-01-05'))[0]).toMatchObject({ sessions: 1, secs: '7200', inb: '5' });
    expect((await usage('2024-01-06'))[0]).toMatchObject({ sessions: 1, secs: '1', inb: '9' });
  });

  it('puts the first and last Khartoum hours of a month in that month, and in the right day', async () => {
    await session({ start: '2023-12-31T22:30:00Z', inb: 1 }); // 00:30 on Jan 1 in Khartoum
    await session({ start: '2024-01-31T21:30:00Z', inb: 2 }); // 23:30 on Jan 31 in Khartoum
    await rollup({ now: new Date('2024-02-05T05:00:00Z'), maxBackfillDays: 40 });
    expect((await usage('2024-01-01'))[0]).toMatchObject({ sessions: 1, inb: '1' });
    expect((await usage('2024-01-31'))[0]).toMatchObject({ sessions: 1, inb: '2' });
  });

  it('decides what "today" is in Khartoum, not in UTC', async () => {
    // 23:00 UTC on Jan 9 is already 01:00 on Jan 10 in Khartoum: Jan 9 is complete.
    const r = await rollup({ now: new Date('2024-01-09T23:00:00Z') });
    expect(r.days).toContain('2024-01-09');
    expect(await state('2024-01-10')).toBeUndefined();
    // 21:00 UTC on Jan 9 is still Jan 9 in Khartoum: Jan 9 is not complete yet.
    await db.$executeRawUnsafe('TRUNCATE usage_daily, usage_rollup_state');
    const early = await rollup({ now: new Date('2024-01-09T21:00:00Z') });
    expect(early.days).not.toContain('2024-01-09');
  });

  it('writes a state row for every day, including days with no sessions', async () => {
    await session({ start: '2024-01-05T10:00:00Z' });
    const r = await rollup();
    expect(r.days).toEqual(['2024-01-01', '2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05', '2024-01-06', '2024-01-07', '2024-01-08', '2024-01-09']);
    expect(await state('2024-01-01')).toBe('0');
    expect(await usage('2024-01-01')).toEqual([]);
    expect(await state('2024-01-05')).toBe('1');
  });

  it('never rolls up today', async () => {
    await session({ start: '2024-01-10T01:00:00Z' });
    await rollup();
    expect(await state('2024-01-10')).toBeUndefined();
    expect(await state('2024-01-09')).toBe('0');
  });

  it('is idempotent', async () => {
    await session({ start: '2024-01-05T10:00:00Z', inb: 7 });
    await rollup();
    const first = await usage('2024-01-05');
    const again = await rollup();
    expect(again.backfilled).toBe(0);
    expect(await usage('2024-01-05')).toEqual(first);
    expect(await db.usageDaily.count()).toBe(1);
  });

  it('corrects a recent day when a session closes late, but leaves old days final', async () => {
    const recent = await session({ start: '2024-01-09T10:00:00Z', open: true, inb: 100 });
    const old = await session({ start: '2024-01-02T10:00:00Z', inb: 100 });
    await rollup();
    await db.$executeRawUnsafe(`UPDATE radacct SET acctinputoctets = 500 WHERE acctuniqueid = $1`, recent);
    await db.$executeRawUnsafe(`UPDATE radacct SET acctinputoctets = 500 WHERE acctuniqueid = $1`, old);
    await rollup();
    expect((await usage('2024-01-09'))[0].inb).toBe('500'); // inside the lookback window
    expect((await usage('2024-01-02'))[0].inb).toBe('100'); // final
  });

  it('refills a day that was missing from the middle', async () => {
    await session({ start: '2024-01-04T10:00:00Z' });
    await rollup();
    await db.$executeRawUnsafe(`DELETE FROM usage_rollup_state WHERE day = '2024-01-04'`);
    await db.$executeRawUnsafe(`DELETE FROM usage_daily WHERE day = '2024-01-04'`);
    const r = await rollup();
    expect(r.days).toContain('2024-01-04');
    expect(r.backfilled).toBe(1);
    expect(await state('2024-01-04')).toBe('1');
  });

  it('fills never-rolled-up days oldest first, a bounded number per run', async () => {
    const later = new Date('2024-01-20T05:00:00Z'); // yesterday = 01-19
    const r1 = await rollup({ now: later, maxBackfillDays: 5 });
    expect(r1.days.slice(0, 5)).toEqual(['2024-01-01', '2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05']);
    expect(r1.days.slice(5)).toEqual(['2024-01-17', '2024-01-18', '2024-01-19']); // the lookback window
    expect(r1.backfilled).toBe(5);
    expect(r1.remainingBackfill).toBe(11); // 01-06..01-16
    const r2 = await rollup({ now: later, maxBackfillDays: 5 });
    expect(r2.days.slice(0, 5)).toEqual(['2024-01-06', '2024-01-07', '2024-01-08', '2024-01-09', '2024-01-10']);
  });

  it('lets only one run proceed at a time', async () => {
    const results = await Promise.all([rollup(), rollup(), rollup()]);
    expect(results.filter((r) => r.skipped)).toHaveLength(2);
  });

  it('rejects unusable options', async () => {
    await expect(rollup({ lookbackDays: 0 })).rejects.toThrow(RangeError);
    await expect(rollup({ maxBackfillDays: 1000 })).rejects.toThrow(RangeError);
    await expect(rollup({ earliestDay: '24-1-1' })).rejects.toThrow(RangeError);
  });

  it('is what lets retention retire a partition: blocked before, dropped after', async () => {
    for (const [i, d] of ['2024-01-03', '2024-01-17', '2024-01-31'].entries()) {
      await session({ start: `${d}T08:00:00Z`, user: `CODE${i}`, inb: 10 * (i + 1) });
    }
    const dir = await mkdtemp(join(tmpdir(), 'rollup-retention-'));
    try {
      const retire = () =>
        runRadacctRetention(
          { db, store: new LocalDirArchiveStore(dir), connect },
          { mode: 'drop', keepMonths: 13, maxPerRun: 5, now: new Date('2026-11-25T12:00:00Z') },
        );
      const before = await retire();
      expect(before.blocked.map((b) => b.partition)).toEqual(['radacct_p202401']);
      expect(before.dropped).toEqual([]);

      const feb = new Date('2024-02-05T05:00:00Z');
      for (let i = 0; i < 3; i++) await rollup({ now: feb, maxBackfillDays: 20 });

      const after = await retire();
      expect(after.blocked).toEqual([]);
      expect(after.dropped).toEqual(['radacct_p202401']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
