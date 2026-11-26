import type { PrismaClient } from './generated/client.js';

/** Rows counted in radacct_default stop here; any count is already an alert. */
const DEFAULT_ROWS_CAP = 1000;
/** Fewer months of future partitions than this is an alert. */
export const MIN_MONTHS_AHEAD = 2;

export interface PartitionUpkeepResult {
  /** Another instance held the lock; nothing was done. */
  skipped: boolean;
  /** Partitions created by this run. */
  created: number;
  /** Newest monthly partition as YYYY-MM, or null if there is none. */
  latestMonth: string | null;
  /** Whole months from the current UTC month to latestMonth. */
  monthsAhead: number;
  /** Rows sitting in radacct_default (capped at 1000). */
  defaultRows: number;
}

/** Whole months from `now`'s UTC month to a YYYY-MM string. */
export function monthsBetween(now: Date, yyyymm: string): number {
  const [y, m] = yyyymm.split('-').map(Number);
  return (y - now.getUTCFullYear()) * 12 + (m - 1 - now.getUTCMonth());
}

/** What the admin must hear about. Empty means healthy. */
export function partitionAlerts(r: PartitionUpkeepResult): string[] {
  if (r.skipped) return [];
  const alerts: string[] = [];
  if (r.defaultRows > 0) {
    alerts.push(
      `radacct_default holds ${r.defaultRows >= DEFAULT_ROWS_CAP ? `${DEFAULT_ROWS_CAP}+` : r.defaultRows} row(s): accounting rows fell outside every monthly partition.`,
    );
  }
  if (r.latestMonth === null) {
    alerts.push('radacct has no monthly partitions.');
  } else if (r.monthsAhead < MIN_MONTHS_AHEAD) {
    alerts.push(
      `Only ${r.monthsAhead} month(s) of radacct partitions ahead (newest ${r.latestMonth}); expected at least ${MIN_MONTHS_AHEAD}.`,
    );
  }
  return alerts;
}

/**
 * Creates the radacct monthly partitions up to `monthsAhead` and reports on
 * the table's health. Safe to run on several instances at once: a transaction
 * advisory lock lets one proceed and the rest return `skipped`.
 */
export async function ensureRadacctPartitions(
  db: PrismaClient,
  opts: { monthsAhead?: number; now?: Date } = {},
): Promise<PartitionUpkeepResult> {
  const monthsAhead = opts.monthsAhead ?? 3;
  if (!Number.isInteger(monthsAhead) || monthsAhead < 0 || monthsAhead > 24) {
    throw new RangeError('monthsAhead must be an integer from 0 to 24.');
  }
  const now = opts.now ?? new Date();

  return db.$transaction(async (tx) => {
    const [lock] = await tx.$queryRaw<{ locked: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtext('radacct_partition_upkeep')) AS locked`;
    if (!lock.locked) {
      return { skipped: true, created: 0, latestMonth: null, monthsAhead: 0, defaultRows: 0 };
    }

    const [made] = await tx.$queryRaw<{ created: number }[]>`
      SELECT radacct_ensure_partitions(${monthsAhead}::int) AS created`;
    const [latest] = await tx.$queryRaw<{ ym: string | null }[]>`
      SELECT to_char(to_date(max(substr(c.relname, 10)), 'YYYYMM'), 'YYYY-MM') AS ym
      FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent = 'radacct'::regclass AND c.relname ~ '^radacct_p[0-9]{6}$'`;
    const [dflt] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM (SELECT 1 FROM radacct_default LIMIT ${DEFAULT_ROWS_CAP}) s`;

    return {
      skipped: false,
      created: made.created,
      latestMonth: latest.ym,
      monthsAhead: latest.ym ? monthsBetween(now, latest.ym) : 0,
      defaultRows: dflt.n,
    };
  });
}
