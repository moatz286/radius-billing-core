import type { Client } from 'pg';
import type { PrismaClient } from './generated/client.js';
import { khartoumDay } from './radacct-partitions.js';

/**
 * Daily usage rollup (blueprint 2.4), the job radacct retention depends on.
 *
 * For each Khartoum day (UTC+2, midnight to midnight) it replaces that day's rows in usage_daily with totals per
 * (username, NAS) and writes a usage_rollup_state row whose source_rows is the
 * number of radacct rows that day. Retention only retires a partition when
 * every day has such a row and its source_rows still equals the partition's.
 *
 * - A session belongs to the Khartoum day it STARTED; its whole duration and
 *   octets are counted there. This is the same rule retention checks, and the
 *   monthly partitions start at Khartoum midnight, so a day is never split
 *   between two partitions.
 * - A row with no username is counted under '' so the row count still adds up.
 * - Today is never rolled up. Yesterday and a few days before it are redone on
 *   every run, so a session that closes late corrects its day. Older days are final.
 * - Days that were never rolled up (first run, or a gap) are filled oldest first,
 *   a bounded number per run.
 * - Every day gets a state row, including days with no sessions.
 * - Rolling a day up twice gives the same result.
 */

export interface RollupOptions {
  now?: Date;
  /** Days up to and including yesterday (Khartoum) that are recomputed every run. */
  lookbackDays?: number;
  /** Never-rolled-up days filled per run, oldest first. */
  maxBackfillDays?: number;
  /** First day to roll up (YYYY-MM-DD). Default: first day of the oldest monthly partition. */
  earliestDay?: string;
}

export interface RollupDeps {
  db: PrismaClient;
  /** Opens a new session to the same database (for the run lock). */
  connect: () => Promise<Client>;
}

export interface RollupReport {
  skipped: boolean;
  /** Days written this run, ascending. */
  days: string[];
  /** Of those, days that had never been rolled up. */
  backfilled: number;
  /** Never-rolled-up days still waiting for a later run. */
  remainingBackfill: number;
  /** Total radacct rows covered by the days written. */
  sourceRows: number;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

const isoDay = (d: Date) => d.toISOString().slice(0, 10);
/** Adds whole days to a YYYY-MM-DD string (calendar arithmetic, no time zone involved). */
export function addDays(day: string, n: number): string {
  return isoDay(new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS));
}

function validate(o: RollupOptions): Required<Pick<RollupOptions, 'lookbackDays' | 'maxBackfillDays'>> {
  const lookbackDays = o.lookbackDays ?? 3;
  const maxBackfillDays = o.maxBackfillDays ?? 62;
  if (!Number.isInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 14) {
    throw new RangeError('lookbackDays must be an integer from 1 to 14.');
  }
  if (!Number.isInteger(maxBackfillDays) || maxBackfillDays < 1 || maxBackfillDays > 400) {
    throw new RangeError('maxBackfillDays must be an integer from 1 to 400.');
  }
  if (o.earliestDay !== undefined && (!DAY_RE.test(o.earliestDay) || Number.isNaN(Date.parse(o.earliestDay)))) {
    throw new RangeError('earliestDay must be a date like 2026-01-31.');
  }
  return { lookbackDays, maxBackfillDays };
}

export async function runUsageRollup(deps: RollupDeps, opts: RollupOptions = {}): Promise<RollupReport> {
  const { lookbackDays, maxBackfillDays } = validate(opts);
  const empty: RollupReport = { skipped: false, days: [], backfilled: 0, remainingBackfill: 0, sourceRows: 0 };

  const lock = await deps.connect();
  try {
    const { rows } = await lock.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock(hashtext('usage_rollup')) AS ok`);
    if (!rows[0].ok) return { ...empty, skipped: true };
    return await run(deps.db, opts, lookbackDays, maxBackfillDays, empty);
  } finally {
    await lock.query('SELECT pg_advisory_unlock_all()').catch(() => undefined);
    await lock.end().catch(() => undefined);
  }
}

async function run(
  db: PrismaClient,
  opts: RollupOptions,
  lookbackDays: number,
  maxBackfillDays: number,
  report: RollupReport,
): Promise<RollupReport> {
  const today = khartoumDay(opts.now ?? new Date()); // Khartoum's calendar day
  const yesterday = addDays(today, -1);

  let earliest = opts.earliestDay;
  if (!earliest) {
    const [first] = await db.$queryRaw<{ ym: string | null }[]>`
      SELECT min(substr(c.relname, 10)) AS ym
      FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent = 'radacct'::regclass AND c.relname ~ '^radacct_p[0-9]{6}$'`;
    earliest = first.ym ? `${first.ym.slice(0, 4)}-${first.ym.slice(4, 6)}-01` : yesterday; // first Khartoum day of the oldest partition
  }
  if (earliest > yesterday) earliest = yesterday;

  // Days never rolled up, oldest first (this also repairs gaps in the middle).
  const missing = await db.$queryRaw<{ day: string }[]>`
    SELECT d::date::text AS day
    FROM generate_series(${earliest}::date, ${yesterday}::date, interval '1 day') d
    LEFT JOIN usage_rollup_state s ON s.day = d::date
    WHERE s.day IS NULL
    ORDER BY d`;
  const backfill = missing.slice(0, maxBackfillDays).map((r) => r.day);

  const recent: string[] = [];
  for (let i = lookbackDays - 1; i >= 0; i--) {
    const d = addDays(yesterday, -i);
    if (d >= earliest) recent.push(d);
  }
  const days = [...new Set([...backfill, ...recent])].sort();
  // Days still waiting after this run. The lookback days are written now, so
  // they do not count even when they had never been rolled up before.
  const written = new Set(days);
  report.remainingBackfill = missing.filter((r) => !written.has(r.day)).length;

  for (const day of days) report.sourceRows += await rollUpDay(db, day);
  report.days = days;
  report.backfilled = backfill.length;
  return report;
}

/** Replaces one day's totals. Returns the number of radacct rows it covered. */
async function rollUpDay(db: PrismaClient, day: string): Promise<number> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`DELETE FROM usage_daily WHERE day = ${day}::date`;
    // One statement, so the totals and source_rows come from the same snapshot.
    const [r] = await tx.$queryRaw<{ n: string }[]>`
      WITH agg AS (
        SELECT coalesce(username, '') AS username, nasipaddress,
               count(*)::int AS sessions,
               coalesce(sum(acctsessiontime), 0)::bigint AS secs,
               coalesce(sum(acctinputoctets), 0)::bigint AS inb,
               coalesce(sum(acctoutputoctets), 0)::bigint AS outb
        FROM radacct
        WHERE acctstarttime >= (${day}::date)::timestamp AT TIME ZONE 'Africa/Khartoum'
          AND acctstarttime <  ((${day}::date) + 1)::timestamp AT TIME ZONE 'Africa/Khartoum'
        GROUP BY 1, 2),
      ins AS (
        INSERT INTO usage_daily (day, username, nasipaddress, sessions, session_seconds, input_octets, output_octets)
        SELECT ${day}::date, username, nasipaddress, sessions, secs, inb, outb FROM agg
        RETURNING 1)
      INSERT INTO usage_rollup_state (day, source_rows, rolled_up_at)
      VALUES (${day}::date, (SELECT coalesce(sum(sessions), 0) FROM agg), now())
      ON CONFLICT (day) DO UPDATE SET source_rows = EXCLUDED.source_rows, rolled_up_at = EXCLUDED.rolled_up_at
      RETURNING source_rows::text AS n`;
    return Number(r.n);
  });
}
