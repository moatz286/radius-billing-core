import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { LocalDirArchiveStore, type ArchiveStore } from '@app/archive';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import copyStreams from 'pg-copy-streams';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from './generated/client.js';
import { KHARTOUM_UTC_OFFSET_MS, khartoumDay } from './radacct-partitions.js';
import {
  retentionAlerts,
  rollupGaps,
  runRadacctRetention,
  type RetentionOptions,
} from './radacct-retention.js';

// Needs a real Postgres: TEST_DATABASE_URL=postgresql://postgres:pw@pg:5432/radius_test
const PG = process.env.TEST_DATABASE_URL;
const DB_NAME = 'radius_retention_test';
const NOW = new Date('2026-11-25T12:00:00Z'); // keepMonths 13 => 2025-10 and older are retired

describe.skipIf(!PG)('radacct retention', () => {
  let db: PrismaClient;
  let url: string;
  let dir: string;
  let store: LocalDirArchiveStore;

  const connect = async () => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    return c;
  };
  const opts = (o: Partial<RetentionOptions> = {}): RetentionOptions => ({
    mode: 'drop', keepMonths: 13, maxPerRun: 5, now: NOW, keyPrefix: 'radacct/', ...o,
  });
  // Pass null to run with no store at all (undefined would fall back to the default).
  const run = (o: Partial<RetentionOptions> = {}, s: ArchiveStore | null = store) =>
    runRadacctRetention({ db, store: s ?? undefined, connect }, opts(o));

  const exists = async (name: string) =>
    (await db.$queryRawUnsafe<{ r: string | null }[]>(`SELECT to_regclass('${name}')::text AS r`))[0].r !== null;
  const attached = async (name: string) =>
    (
      await db.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM pg_inherits WHERE inhparent='radacct'::regclass AND inhrelid = to_regclass('${name}')`,
      )
    )[0].n === 1;

  /** Creates radacct_pYYYYMM with `rows` rows spread over its days, and (optionally) the matching rollup. */
  async function makeOld(ym: string, o: { rows?: number; rollup?: boolean } = {}) {
    const [y, m] = ym.split('-').map(Number);
    const name = `radacct_p${y}${String(m).padStart(2, '0')}`;
    // A Khartoum month starts at Khartoum midnight: 22:00 UTC the evening before.
    const from = new Date(Date.UTC(y, m - 1, 1) - KHARTOUM_UTC_OFFSET_MS);
    const to = new Date(Date.UTC(y, m, 1) - KHARTOUM_UTC_OFFSET_MS);
    await db.$executeRawUnsafe(
      `CREATE TABLE "${name}" PARTITION OF radacct FOR VALUES FROM ('${from.toISOString()}') TO ('${to.toISOString()}')`,
    );
    const rows = o.rows ?? 4;
    for (let i = 0; i < rows; i++) {
      const start = new Date(from.getTime() + (i % 2) * 86_400_000 + i * 1000); // days 1 and 2
      // A hostile-looking username keeps the CSV honest: comma, quote, newline.
      const user = i === 0 ? 'we"ird,\nname' : `CODE${i}`;
      await db.$executeRawUnsafe(
        `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctinputoctets)
         VALUES ($1, $2, $3, '10.200.1.2', $4, 100)`,
        `s${ym}-${i}`, `u${ym}-${i}`, user, start,
      );
    }
    if (o.rollup !== false) await rollUp(name, from, to);
    return { name, from, to };
  }

  /** What the rollup job will do: one state row per day, source_rows = rows that day. */
  async function rollUp(name: string, from: Date, to: Date) {
    await db.$executeRawUnsafe(
      `INSERT INTO usage_rollup_state (day, source_rows)
       SELECT d::date, (SELECT count(*) FROM "${name}" WHERE (acctstarttime AT TIME ZONE 'Africa/Khartoum')::date = d::date)
       FROM generate_series($1::date, ($2::date - 1), interval '1 day') d
       ON CONFLICT (day) DO UPDATE SET source_rows = EXCLUDED.source_rows`,
      khartoumDay(from), khartoumDay(to),
    );
  }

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
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'retention-'));
    store = new LocalDirArchiveStore(dir);
    // Remove every old partition (attached or detached) and all bookkeeping.
    const old = await db.$queryRaw<{ relname: string }[]>`
      SELECT relname FROM pg_class WHERE relname ~ '^radacct_p(20[0-1][0-9]|202[0-4])[0-9]{2}$' OR relname ~ '^radacct_p2025(0[1-9]|1[01])$' OR relname = 'restore_check'`;
    for (const { relname } of old) await db.$executeRawUnsafe(`DROP TABLE IF EXISTS "${relname}"`);
    await db.$executeRawUnsafe('TRUNCATE radacct_archive, usage_rollup_state, usage_daily');
  });

  it('dry-run reports what it would retire and changes nothing', async () => {
    const p = await makeOld('2024-01');
    const r = await run({ mode: 'dry-run' }, null);
    expect(r).toMatchObject({ candidates: [p.name], blocked: [], detached: [], archived: [], dropped: [] });
    expect(await attached(p.name)).toBe(true);
    expect(await db.radacctArchive.count()).toBe(0);
    expect(retentionAlerts(r)).toEqual([]);
  });

  it('never touches partitions inside the keep window or the default partition', async () => {
    await makeOld('2025-11'); // 12 months back: kept (13 months = this month + 12 before)
    const r = await run();
    expect(r.candidates).toEqual([]);
    expect(await attached('radacct_p202511')).toBe(true);
    expect(await attached('radacct_default')).toBe(true);
    await db.$executeRawUnsafe('DROP TABLE radacct_p202511');
  });

  it('retires a partition whose month is exactly 13 months back', async () => {
    const p = await makeOld('2025-10');
    expect((await run({ mode: 'dry-run' }, null)).candidates).toEqual([p.name]);
  });

  describe('the rollup guard', () => {
    it('blocks a partition with no rollup and leaves it attached', async () => {
      const p = await makeOld('2024-01', { rollup: false });
      const r = await run();
      expect(r.blocked).toEqual([{ partition: p.name, reasons: [expect.stringContaining('no usage rollup')] }]);
      expect(r.detached).toEqual([]);
      expect(await attached(p.name)).toBe(true);
      expect(retentionAlerts(r)[0]).toContain('blocked');
      expect(existsSync(join(dir, 'radacct'))).toBe(false);
    });

    it('blocks when rows arrived after the rollup', async () => {
      const p = await makeOld('2024-01');
      await db.$executeRawUnsafe(
        `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime)
         VALUES ('late','late','CODE9','10.200.1.2', $1)`, new Date(Date.UTC(2024, 0, 1, 12)),
      );
      const r = await run();
      expect(r.blocked[0].reasons[0]).toContain('differ from their usage rollup');
      expect(await attached(p.name)).toBe(true);
    });

    it('blocks when a single day is missing', async () => {
      const p = await makeOld('2024-01');
      await db.$executeRawUnsafe(`DELETE FROM usage_rollup_state WHERE day = '2024-01-15'`);
      expect((await rollupGaps(db, p.name, p.from, p.to))[0]).toContain('1 day(s) have no usage rollup (first 2024-01-15)');
    });

    it('blocks a partition whose bounds are not the month its name says', async () => {
      await db.$executeRawUnsafe(
        // A UTC month: right length, wrong start for a Khartoum month named 2024-02.
        `CREATE TABLE radacct_p202402 PARTITION OF radacct FOR VALUES FROM ('2024-02-01 00:00:00+00') TO ('2024-03-01 00:00:00+00')`,
      );
      const r = await run();
      expect(r.blocked[0].reasons[0]).toContain('Unexpected partition bounds');
    });
  });

  it('archive mode detaches and archives, but keeps the data', async () => {
    const p = await makeOld('2024-01', { rows: 5 });
    const r = await run({ mode: 'archive' });
    expect(r).toMatchObject({ detached: [p.name], archived: [p.name], dropped: [] });
    expect(await attached(p.name)).toBe(false);
    expect(await exists(p.name)).toBe(true); // detached, still there
    const row = await db.radacctArchive.findUniqueOrThrow({ where: { partitionName: p.name } });
    expect(row).toMatchObject({ state: 'ARCHIVED', rowCount: 5n });
    expect(row.archiveUri).toMatch(/radacct_p202401\.csv\.gz$/);
    expect(await store.stat(row.archiveUri!)).toMatchObject({ md5: row.archiveMd5, bytes: Number(row.archiveBytes) });
  });

  it('drop mode archives, verifies and drops; the archive restores to the same rows', async () => {
    const p = await makeOld('2024-01', { rows: 5 });
    const before = await db.$queryRawUnsafe<{ username: string }[]>(`SELECT username FROM "${p.name}" ORDER BY radacctid`);
    const r = await run();
    expect(r).toMatchObject({ detached: [p.name], archived: [p.name], dropped: [p.name] });
    expect(await exists(p.name)).toBe(false);
    const row = await db.radacctArchive.findUniqueOrThrow({ where: { partitionName: p.name } });
    expect(row.state).toBe('DROPPED');
    expect(row.droppedAt).not.toBeNull();

    // Restore from the archive alone and compare.
    const csv = gunzipSync(await readFile(fileURLToPath(row.archiveUri!)));
    const c = await connect();
    await c.query(`CREATE TABLE restore_check (LIKE radacct INCLUDING DEFAULTS)`);
    await new Promise<void>((resolve, reject) => {
      const sink = c.query(copyStreams.from(`COPY restore_check FROM STDIN WITH (FORMAT csv, HEADER true)`));
      Readable.from([csv]).pipe(sink).on('finish', resolve).on('error', reject);
    });
    const restored = await c.query<{ username: string }>(`SELECT username FROM restore_check ORDER BY radacctid`);
    await c.end();
    expect(restored.rows.map((x) => x.username)).toEqual(before.map((x) => x.username));
    expect(restored.rows[0].username).toBe('we"ird,\nname');
  });

  it('archives an empty partition', async () => {
    const p = await makeOld('2024-01', { rows: 0 });
    expect((await run()).dropped).toEqual([p.name]);
    expect((await db.radacctArchive.findUniqueOrThrow({ where: { partitionName: p.name } })).rowCount).toBe(0n);
  });

  it('refuses to drop when the archive object was altered', async () => {
    const p = await makeOld('2024-01');
    await run({ mode: 'archive' });
    const row = await db.radacctArchive.findUniqueOrThrow({ where: { partitionName: p.name } });
    await writeFile(fileURLToPath(row.archiveUri!), 'corrupted');
    await expect(run()).rejects.toThrow(/differs from the ledger/);
    expect(await exists(p.name)).toBe(true);
    expect((await db.radacctArchive.findUniqueOrThrow({ where: { partitionName: p.name } })).state).toBe('ARCHIVED');
  });

  it('refuses to drop when the archive object is missing', async () => {
    const p = await makeOld('2024-01');
    await run({ mode: 'archive' });
    const row = await db.radacctArchive.findUniqueOrThrow({ where: { partitionName: p.name } });
    await rm(fileURLToPath(row.archiveUri!));
    await expect(run()).rejects.toThrow(/missing/);
    expect(await exists(p.name)).toBe(true);
  });

  it('refuses to drop when the table changed after it was archived', async () => {
    const p = await makeOld('2024-01');
    await run({ mode: 'archive' });
    await db.$executeRawUnsafe(
      // A partition does not inherit the parent's identity default, so give the id.
      `INSERT INTO "${p.name}" (radacctid, acctsessionid, acctuniqueid, nasipaddress, acctstarttime) VALUES (999999,'x','x','10.0.0.1', $1)`,
      new Date(Date.UTC(2024, 0, 3)),
    );
    await expect(run()).rejects.toThrow(/not dropping/);
    expect(await exists(p.name)).toBe(true);
  });

  it('resumes after a failed upload: stays detached, then finishes next run', async () => {
    const p = await makeOld('2024-01');
    const flaky: ArchiveStore = {
      put: () => Promise.reject(new Error('bucket unavailable')),
      stat: (u) => store.stat(u),
    };
    await expect(run({}, flaky)).rejects.toThrow('bucket unavailable');
    expect(await attached(p.name)).toBe(false);
    expect((await db.radacctArchive.findUniqueOrThrow({ where: { partitionName: p.name } })).state).toBe('DETACHED');
    const again = await run();
    expect(again).toMatchObject({ detached: [], archived: [p.name], dropped: [p.name] });
  });

  it('does not mark a partition archived when the exported record count differs from the ledger', async () => {
    const p = await makeOld('2024-01', { rows: 3 });
    const failing: ArchiveStore = { put: () => Promise.reject(new Error('down')), stat: (u) => store.stat(u) };
    await expect(run({ mode: 'archive' }, failing)).rejects.toThrow('down'); // leaves it DETACHED, 3 rows
    await db.radacctArchive.update({ where: { partitionName: p.name }, data: { rowCount: 99n } });
    await expect(run({ mode: 'archive' })).rejects.toThrow(/holds 3 record\(s\) but the partition had 99/);
    expect((await db.radacctArchive.findUniqueOrThrow({ where: { partitionName: p.name } })).state).toBe('DETACHED');
    expect(await exists(p.name)).toBe(true);
  });

  it('retires at most maxPerRun new partitions, oldest first', async () => {
    const a = await makeOld('2024-01');
    const b = await makeOld('2024-02');
    const c = await makeOld('2024-03');
    const r1 = await run({ maxPerRun: 1 });
    expect(r1.detached).toEqual([a.name]);
    expect(await attached(b.name) && (await attached(c.name))).toBe(true);
    const r2 = await run({ maxPerRun: 2 });
    expect(r2.detached).toEqual([b.name, c.name]);
  });

  it('lets only one run proceed at a time', async () => {
    await makeOld('2024-01');
    const results = await Promise.all([run(), run(), run()]);
    expect(results.filter((r) => r.skipped)).toHaveLength(2);
    expect(results.filter((r) => !r.skipped)[0].dropped).toHaveLength(1);
  });

  it('keeps blocked partitions out of the ledger and processes the rest', async () => {
    const bad = await makeOld('2024-01', { rollup: false });
    const good = await makeOld('2024-02');
    const r = await run();
    expect(r.blocked.map((b) => b.partition)).toEqual([bad.name]);
    expect(r.dropped).toEqual([good.name]);
    expect(await attached(bad.name)).toBe(true);
  });

  it('rejects unsafe options and a missing store', async () => {
    await expect(run({ keepMonths: 1 })).rejects.toThrow(RangeError);
    await expect(run({ maxPerRun: 0 })).rejects.toThrow(RangeError);
    await expect(run({ mode: 'drop' }, null)).rejects.toThrow(/needs an archive store/);
  });
});
