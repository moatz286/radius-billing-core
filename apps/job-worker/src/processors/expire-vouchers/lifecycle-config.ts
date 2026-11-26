export interface LifecycleConfig {
  batchSize: number;
  lookbackHours: number;
  /** Rounds per run while a backlog remains. */
  maxRounds: number;
}

function intInRange(name: string, raw: string | undefined, def: number, min: number, max: number): number {
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  return n;
}

export function parseLifecycleConfig(env: NodeJS.ProcessEnv): LifecycleConfig {
  return {
    batchSize: intInRange('VOUCHER_LIFECYCLE_BATCH', env.VOUCHER_LIFECYCLE_BATCH, 500, 10, 5000),
    lookbackHours: intInRange('VOUCHER_LIFECYCLE_LOOKBACK_HOURS', env.VOUCHER_LIFECYCLE_LOOKBACK_HOURS, 48, 1, 24 * 14),
    maxRounds: intInRange('VOUCHER_LIFECYCLE_MAX_ROUNDS', env.VOUCHER_LIFECYCLE_MAX_ROUNDS, 10, 1, 100),
  };
}
