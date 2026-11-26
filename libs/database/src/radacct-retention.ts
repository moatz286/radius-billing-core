import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream';
import { createGzip } from 'node:zlib';
import { createCsvRowCounter, type ArchiveStore } from '@app/archive';
import type { Client } from 'pg';
import copyStreams from 'pg-copy-streams';
import type { PrismaClient } from './generated/client.js';
import { KHARTOUM_UTC_OFFSET_MS, khartoumDay, monthsBetween } from './radacct-partitions.js';

/**
 * radacct retention (blueprint 2.4): keep `keepMonths` months online.
 * Months and days are Khartoum's: partition radacct_pYYYYMM runs from Khartoum
 * midnight on the 1st, so every Khartoum day lies inside a single partition.
 *
 * Each old monthly partition goes through four steps, and each step is
 * recorded in radacct_archive so a crashed run resumes where it stopped:
 *
 *   1. GUARD    every day in the partition has a usage_rollup_state row whose
 *               source_rows equals the rows actually in the partition. If not,
 *               the partition is left alone and reported as blocked.
 *   2. DETACH   the partition leaves radacct (row count recorded).
 *   3. ARCHIVE  the rows stream out as gzipped CSV to object storage. The
 *               records written are counted independently and must equal the
 *               recorded row count.
 *   4. DROP     only in mode 'drop', and only after the store reports, by
 *               looking at the object again, the same size and md5 as the
 *               ledger, and the detached table still has the recorded row count.
 *
 * Restore: gunzip the object, then
 *   CREATE TABLE r (LIKE radacct INCLUDING DEFAULTS);
 *   COPY r FROM STDIN WITH (FORMAT csv, HEADER true);
 * and ATTACH it as a partition if it should be queryable again.
 */

export type RetentionMode = 'dry-run' | 'archive' | 'drop';

export interface RetentionOptions {
  mode: RetentionMode;
  /** Months kept online, counting the current month. The blueprint says 13. */
  keepMonths: number;
  /** New partitions detached per run; archiving of already-detached ones is not limited. */
  maxPerRun: number;
  now?: Date;
  /** Object key prefix, e.g. "radacct/". */
  keyPrefix?: string;
}

export interface RetentionDeps {
  db: PrismaClient;
  /** Required unless mode is 'dry-run'. */
  store?: ArchiveStore;
  /** Opens a new session to the same database (used for the run lock and for COPY). */
  connect: () => Promise<Client>;
}

export interface BlockedPartition {
  partition: string;
  reasons: string[];
}

export interface RetentionReport {
  /** Another instance holds the retention lock. */
  skipped: boolean;
  mode: RetentionMode;
  /** Old enough to retire and not yet in the ledger (before the guard). */
  candidates: string[];
  blocked: BlockedPartition[];
  detached: string[];
  archived: string[];
  dropped: string[];
}

export class RetentionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetentionError';
  }
}

const PARTITION_RE = /^radacct_p(\d{4})(\d{2})$/;
const { to: copyTo } = copyStreams;

/** The only way a table name reaches SQL text. */
function assertPartitionName(name: string): string {
  if (!PARTITION_RE.test(name)) throw new RetentionError(`Not a radacct monthly partition: ${name}`);
  return `"${name}"`;
}

/** The instants a partition named radacct_pYYYYMM must cover: that Khartoum month. */
function monthBounds(name: string): { from: Date; to: Date; ym: string } {
  const m = PARTITION_RE.exec(name)!;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  return {
    from: new Date(Date.UTC(y, mo - 1, 1) - KHARTOUM_UTC_OFFSET_MS),
    to: new Date(Date.UTC(y, mo, 1) - KHARTOUM_UTC_OFFSET_MS),
    ym: `${m[1]}-${m[2]}`,
  };
}

/** Why a partition may not be retired yet; empty means every day is covered. */
export async function rollupGaps(db: PrismaClient, partition: string, from: Date, to: Date): Promise<string[]> {
  const table = assertPartitionName(partition);
  const rows = await db.$queryRawUnsafe<
    { day: string; expected: string | null; actual: string; missing: boolean }[]
  >(
    `WITH days AS (
       SELECT d::date AS day FROM generate_series($1::date, ($2::date - 1), interval '1 day') d),
     actual AS (
       SELECT (acctstarttime AT TIME ZONE 'Africa/Khartoum')::date AS day, count(*)::bigint AS n FROM ${table} GROUP BY 1)
     SELECT days.day::text AS day, s.source_rows::text AS expected,
            coalesce(a.n, 0)::text AS actual, (s.day IS NULL) AS missing
     FROM days
     LEFT JOIN usage_rollup_state s ON s.day = days.day
     LEFT JOIN actual a ON a.day = days.day
     WHERE s.day IS NULL OR s.source_rows <> coalesce(a.n, 0)
     ORDER BY days.day`,
    khartoumDay(from),
    khartoumDay(to),
  );
  const missing = rows.filter((r) => r.missing);
  const changed = rows.filter((r) => !r.missing);
  const reasons: string[] = [];
  if (missing.length) {
    reasons.push(`${missing.length} day(s) have no usage rollup (first ${missing[0].day}).`);
  }
  if (changed.length) {
    const c = changed[0];
    reasons.push(
      `${changed.length} day(s) differ from their usage rollup (first ${c.day}: rolled up ${c.expected}, now ${c.actual}).`,
    );
  }
  return reasons;
}

/** What needs a person's attention. In dry-run nothing does: it is a preview. */
export function retentionAlerts(r: RetentionReport): string[] {
  if (r.skipped || r.mode === 'dry-run') return [];
  return r.blocked.map((b) => `${b.partition} is past retention but blocked: ${b.reasons.join(' ')}`);
}

/** Attached monthly partitions with their real bounds as instants (independent of the session time zone). */
async function listAttached(db: PrismaClient): Promise<{ name: string; lower: Date | null; upper: Date | null }[]> {
  return db.$queryRaw`
    SELECT c.relname AS name, b.m[1]::timestamptz AS lower, b.m[2]::timestamptz AS upper
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    LEFT JOIN LATERAL (
      SELECT regexp_match(pg_get_expr(c.relpartbound, c.oid), 'FROM \\(''([^'']+)''\\) TO \\(''([^'']+)''\\)') AS m) b ON true
    WHERE i.inhparent = 'radacct'::regclass AND c.relname ~ '^radacct_p[0-9]{6}$'
    ORDER BY c.relname`;
}

function validate(o: RetentionOptions, deps: RetentionDeps): void {
  if (!Number.isInteger(o.keepMonths) || o.keepMonths < 2 || o.keepMonths > 120) {
    throw new RangeError('keepMonths must be an integer from 2 to 120.');
  }
  if (!Number.isInteger(o.maxPerRun) || o.maxPerRun < 1 || o.maxPerRun > 50) {
    throw new RangeError('maxPerRun must be an integer from 1 to 50.');
  }
  if (o.mode !== 'dry-run' && !deps.store) {
    throw new RetentionError(`Mode "${o.mode}" needs an archive store.`);
  }
}

export async function runRadacctRetention(
  deps: RetentionDeps,
  opts: RetentionOptions,
): Promise<RetentionReport> {
  validate(opts, deps);
  const report: RetentionReport = {
    skipped: false, mode: opts.mode, candidates: [], blocked: [], detached: [], archived: [], dropped: [],
  };

  // A session-level advisory lock for the whole run: exports take minutes, far
  // too long for a transaction. It is released if this connection dies.
  const lock = await deps.connect();
  try {
    const { rows } = await lock.query<{ ok: boolean }>(
      `SELECT pg_try_advisory_lock(hashtext('radacct_retention')) AS ok`,
    );
    if (!rows[0].ok) return { ...report, skipped: true };
    await run(deps, opts, report);
    return report;
  } finally {
    await lock.query('SELECT pg_advisory_unlock_all()').catch(() => undefined);
    await lock.end().catch(() => undefined);
  }
}

async function run(deps: RetentionDeps, opts: RetentionOptions, report: RetentionReport): Promise<void> {
  const { db } = deps;
  const now = opts.now ?? new Date();

  const inLedger = new Set((await db.radacctArchive.findMany({ select: { partitionName: true } })).map((r) => r.partitionName));
  const old = (await listAttached(db))
    .map((p) => ({ ...p, ...monthBounds(p.name) }))
    .filter((p) => monthsBetween(now, p.ym) <= -opts.keepMonths && !inLedger.has(p.name));
  report.candidates = old.map((p) => p.name);

  // 1 + 2: guard, then detach (at most maxPerRun new ones, oldest first).
  let taken = 0;
  for (const p of old) {
    const reasons: string[] = [];
    if (p.lower?.getTime() !== p.from.getTime() || p.upper?.getTime() !== p.to.getTime()) {
      reasons.push(
        `Unexpected partition bounds: ${p.lower?.toISOString()} to ${p.upper?.toISOString()}, expected ${p.from.toISOString()} to ${p.to.toISOString()} (Khartoum month ${p.ym}).`,
      );
    } else {
      reasons.push(...(await rollupGaps(db, p.name, p.from, p.to)));
    }
    if (reasons.length) {
      report.blocked.push({ partition: p.name, reasons });
      continue;
    }
    if (opts.mode === 'dry-run' || taken >= opts.maxPerRun) continue;
    await detach(db, p.name, p.from, p.to);
    report.detached.push(p.name);
    taken++;
  }
  if (opts.mode === 'dry-run') return;

  // 3 + 4: continue everything in the ledger, including partitions detached by a crashed run.
  const pending = await db.radacctArchive.findMany({
    where: { state: { in: ['DETACHED', 'ARCHIVED'] } },
    orderBy: { partitionName: 'asc' },
  });
  for (const row of pending) {
    let current = row;
    if (current.state === 'DETACHED') {
      current = await archive(deps, current, opts.keyPrefix ?? '');
      report.archived.push(current.partitionName);
    }
    if (opts.mode === 'drop' && current.state === 'ARCHIVED') {
      await drop(deps, current);
      report.dropped.push(current.partitionName);
    }
  }
}

async function detach(db: PrismaClient, name: string, from: Date, to: Date): Promise<void> {
  const table = assertPartitionName(name);
  await db.$transaction(async (tx) => {
    // The parent needs a brief exclusive lock (a default partition rules out
    // DETACH ... CONCURRENTLY). Fail fast rather than queue behind accounting writes.
    await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '5s'`);
    await tx.$executeRawUnsafe(`ALTER TABLE radacct DETACH PARTITION ${table}`);
    const [{ n }] = await tx.$queryRawUnsafe<{ n: string }[]>(`SELECT count(*)::text AS n FROM ${table}`);
    await tx.radacctArchive.create({
      data: { partitionName: name, rangeFrom: from, rangeTo: to, rowCount: BigInt(n) },
    });
  });
}

type LedgerRow = Awaited<ReturnType<PrismaClient['radacctArchive']['findMany']>>[number];

async function archive(deps: RetentionDeps, row: LedgerRow, prefix: string): Promise<LedgerRow> {
  const table = assertPartitionName(row.partitionName);
  const store = deps.store!;
  const client = await deps.connect();
  const counter = createCsvRowCounter();
  try {
    const source = client.query(
      copyTo(`COPY (SELECT * FROM ${table} ORDER BY radacctid) TO STDOUT WITH (FORMAT csv, HEADER true)`),
    );
    const out = new PassThrough();
    pipeline(source, counter.stream, createGzip(), out, () => undefined); // errors destroy `out`, failing put()
    const stored = await store.put(`${prefix}${row.partitionName}.csv.gz`, out);

    const written = counter.records() - 1; // minus the header line
    if (BigInt(written) !== row.rowCount) {
      throw new RetentionError(
        `${row.partitionName}: archive holds ${written} record(s) but the partition had ${row.rowCount}. Left detached.`,
      );
    }
    return await deps.db.radacctArchive.update({
      where: { partitionName: row.partitionName },
      data: {
        state: 'ARCHIVED',
        archiveUri: stored.uri,
        archiveBytes: BigInt(stored.bytes),
        archiveMd5: stored.md5,
        archivedAt: new Date(),
      },
    });
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function drop(deps: RetentionDeps, row: LedgerRow): Promise<void> {
  const table = assertPartitionName(row.partitionName);
  if (!row.archiveUri || row.archiveBytes === null || !row.archiveMd5) {
    throw new RetentionError(`${row.partitionName}: ledger has no archive details; not dropping.`);
  }
  // Look at the object again, as the store holds it now.
  const seen = await deps.store!.stat(row.archiveUri);
  if (!seen) throw new RetentionError(`${row.partitionName}: archive object ${row.archiveUri} is missing; not dropping.`);
  if (BigInt(seen.bytes) !== row.archiveBytes || seen.md5 !== row.archiveMd5) {
    throw new RetentionError(`${row.partitionName}: archive object differs from the ledger (size or md5); not dropping.`);
  }
  await deps.db.$transaction(async (tx) => {
    const [{ n }] = await tx.$queryRawUnsafe<{ n: string }[]>(`SELECT count(*)::text AS n FROM ${table}`);
    if (BigInt(n) !== row.rowCount) {
      throw new RetentionError(`${row.partitionName}: now has ${n} row(s), archived ${row.rowCount}; not dropping.`);
    }
    await tx.$executeRawUnsafe(`DROP TABLE ${table}`);
    await tx.radacctArchive.update({
      where: { partitionName: row.partitionName },
      data: { state: 'DROPPED', droppedAt: new Date() },
    });
  });
}
