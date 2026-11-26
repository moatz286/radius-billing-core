export interface RollupConfig {
  lookbackDays: number;
  maxBackfillDays: number;
  /** First day to roll up; unset means the oldest monthly partition. */
  earliestDay?: string;
}

function intInRange(name: string, raw: string | undefined, def: number, min: number, max: number): number {
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  return n;
}

export function parseRollupConfig(env: NodeJS.ProcessEnv): RollupConfig {
  const earliest = env.USAGE_ROLLUP_EARLIEST_DAY;
  if (earliest && (!/^\d{4}-\d{2}-\d{2}$/.test(earliest) || Number.isNaN(Date.parse(earliest)))) {
    throw new Error('USAGE_ROLLUP_EARLIEST_DAY must be a date like 2026-01-31.');
  }
  return {
    lookbackDays: intInRange('USAGE_ROLLUP_LOOKBACK_DAYS', env.USAGE_ROLLUP_LOOKBACK_DAYS, 3, 1, 14),
    maxBackfillDays: intInRange('USAGE_ROLLUP_MAX_BACKFILL_DAYS', env.USAGE_ROLLUP_MAX_BACKFILL_DAYS, 62, 1, 400),
    ...(earliest ? { earliestDay: earliest } : {}),
  };
}
