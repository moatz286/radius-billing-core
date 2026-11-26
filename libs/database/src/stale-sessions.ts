import type { Client } from 'pg';
import type { PrismaClient } from './generated/client.js';

/**
 * Closes radacct sessions that stopped sending Interim-Updates (a NAS that lost
 * power or its link never sends the Stop).
 *
 * - A session is stale when its last sign of life, acctupdatetime (or its start
 *   if no update ever arrived), is older than the threshold.
 * - It is closed AT that last sign of life, not at "now": nobody knows when it
 *   really ended, and "now" would invent hours of usage.
 * - Setting acctstoptime fires the radacct_stop trigger, which adds the session's
 *   octets and seconds to voucher_usage exactly once.
 * - Rows another transaction holds (for example FreeRADIUS writing an update
 *   right now) are skipped: that session is alive.
 * - If the session was in fact still up, its next Interim-Update finds no open
 *   row and FreeRADIUS starts a new one.
 */

export interface ReapOptions {
  /** Sessions with no sign of life for this long are closed. */
  staleAfterSeconds: number;
  /** Rows closed per statement. */
  batchSize?: number;
  /** Most rows closed in one run. */
  maxPerRun?: number;
  /** Count what would be closed, change nothing. */
  dryRun?: boolean;
  now?: Date;
}

export interface ReapDeps {
  db: PrismaClient;
  /** Opens a new session to the same database (for the run lock). */
  connect: () => Promise<Client>;
}

export interface ReapReport {
  skipped: boolean;
  dryRun: boolean;
  /** Sessions closed (or, in a dry run, that would be). */
  reaped: number;
  /** The most affected NAS devices, biggest first. */
  byNas: { nas: string; count: number }[];
  /** Stale open sessions left for the next run because maxPerRun was reached. */
  moreRemaining: boolean;
}

/** Interim-Updates arrive every plan.interimInterval; allow three missed ones plus a minute. */
export const MISSED_UPDATES = 3;

/**
 * The staleness threshold actually used: never shorter than three times the
 * longest interim interval of any active plan, whatever the configuration says.
 */
export async function staleThresholdSeconds(db: PrismaClient, configuredSeconds: number): Promise<number> {
  const longest = await db.plan.aggregate({ where: { isActive: true }, _max: { interimInterval: true } });
  const floor = longest._max.interimInterval ? MISSED_UPDATES * longest._max.interimInterval + 60 : 0;
  return Math.max(configuredSeconds, floor);
}

/** What the admin must hear about: many sessions lost at once means accounting itself is broken. */
export function reapAlerts(r: ReapReport, alertThreshold: number): string[] {
  if (r.skipped || r.dryRun || r.reaped < alertThreshold) return [];
  const top = r.byNas.slice(0, 3).map((n) => `${n.nas} (${n.count})`).join(', ');
  return [
    `${r.reaped} stale sessions were closed in one run (threshold ${alertThreshold}); most from ${top}. A NAS or the accounting path may be down.`,
  ];
}

function validate(o: ReapOptions): { batchSize: number; maxPerRun: number } {
  const batchSize = o.batchSize ?? 500;
  const maxPerRun = o.maxPerRun ?? 5000;
  if (!Number.isInteger(o.staleAfterSeconds) || o.staleAfterSeconds < 60) {
    throw new RangeError('staleAfterSeconds must be an integer of at least 60.');
  }
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 5000) {
    throw new RangeError('batchSize must be an integer from 1 to 5000.');
  }
  if (!Number.isInteger(maxPerRun) || maxPerRun < 1 || maxPerRun > 100_000) {
    throw new RangeError('maxPerRun must be an integer from 1 to 100000.');
  }
  return { batchSize, maxPerRun };
}

export async function reapStaleSessions(deps: ReapDeps, opts: ReapOptions): Promise<ReapReport> {
  const { batchSize, maxPerRun } = validate(opts);
  const report: ReapReport = { skipped: false, dryRun: opts.dryRun === true, reaped: 0, byNas: [], moreRemaining: false };
  const cutoff = new Date((opts.now ?? new Date()).getTime() - opts.staleAfterSeconds * 1000);

  const lock = await deps.connect();
  try {
    const { rows } = await lock.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock(hashtext('reap_sessions')) AS ok`);
    if (!rows[0].ok) return { ...report, skipped: true };

    const perNas = new Map<string, number>();
    if (opts.dryRun) {
      const found = await deps.db.$queryRaw<{ nas: string; n: number }[]>`
        SELECT host(nasipaddress) AS nas, count(*)::int AS n
        FROM radacct
        WHERE acctstoptime IS NULL AND coalesce(acctupdatetime, acctstarttime) < ${cutoff}::timestamptz
        GROUP BY 1`;
      for (const f of found) perNas.set(f.nas, f.n);
      report.reaped = found.reduce((s, f) => s + f.n, 0);
    } else {
      while (report.reaped < maxPerRun) {
        const limit = Math.min(batchSize, maxPerRun - report.reaped);
        const closed = await reapBatch(deps.db, cutoff, limit);
        for (const c of closed) perNas.set(c.nas, (perNas.get(c.nas) ?? 0) + 1);
        report.reaped += closed.length;
        if (closed.length < limit) break;
      }
      if (report.reaped >= maxPerRun) {
        const [more] = await deps.db.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM (
            SELECT 1 FROM radacct
            WHERE acctstoptime IS NULL AND coalesce(acctupdatetime, acctstarttime) < ${cutoff}::timestamptz LIMIT 1) s`;
        report.moreRemaining = more.n > 0;
      }
    }
    report.byNas = [...perNas].map(([nas, count]) => ({ nas, count })).sort((a, b) => b.count - a.count).slice(0, 10);
    return report;
  } finally {
    await lock.query('SELECT pg_advisory_unlock_all()').catch(() => undefined);
    await lock.end().catch(() => undefined);
  }
}

async function reapBatch(db: PrismaClient, cutoff: Date, limit: number): Promise<{ nas: string }[]> {
  // Oldest first. SKIP LOCKED leaves rows that are being written right now alone.
  return db.$queryRaw<{ nas: string }[]>`
    WITH picked AS (
      SELECT radacctid, acctstarttime FROM radacct
      WHERE acctstoptime IS NULL AND coalesce(acctupdatetime, acctstarttime) < ${cutoff}::timestamptz
      ORDER BY coalesce(acctupdatetime, acctstarttime)
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED)
    UPDATE radacct r SET
      acctstoptime = coalesce(r.acctupdatetime, r.acctstarttime),
      acctsessiontime = coalesce(r.acctsessiontime,
        extract(epoch FROM (coalesce(r.acctupdatetime, r.acctstarttime) - r.acctstarttime))::bigint),
      acctterminatecause = coalesce(r.acctterminatecause, 'Lost-Service')
    FROM picked p
    WHERE r.radacctid = p.radacctid AND r.acctstarttime = p.acctstarttime AND r.acctstoptime IS NULL
    RETURNING host(r.nasipaddress) AS nas`;
}
