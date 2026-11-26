export interface ReapConfig {
  /** 'off' disables the job; 'dry-run' only counts. */
  mode: 'off' | 'dry-run' | 'on';
  staleAfterMinutes: number;
  batchSize: number;
  maxPerRun: number;
  alertThreshold: number;
}

function intInRange(name: string, raw: string | undefined, def: number, min: number, max: number): number {
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  return n;
}

/**
 * The stale threshold is never shorter than three missed interim updates of
 * the slowest active plan, whatever REAP_STALE_AFTER_MINUTES says (see
 * staleThresholdSeconds).
 */
export function parseReapConfig(env: NodeJS.ProcessEnv): ReapConfig {
  const mode = env.REAP_MODE || 'on';
  if (!['off', 'dry-run', 'on'].includes(mode)) throw new Error('REAP_MODE must be off, dry-run or on.');
  const batchSize = intInRange('REAP_BATCH_SIZE', env.REAP_BATCH_SIZE, 500, 10, 5000);
  const maxPerRun = intInRange('REAP_MAX_PER_RUN', env.REAP_MAX_PER_RUN, 5000, 10, 100_000);
  if (maxPerRun < batchSize) throw new Error('REAP_MAX_PER_RUN must not be smaller than REAP_BATCH_SIZE.');
  return {
    mode: mode as ReapConfig['mode'],
    staleAfterMinutes: intInRange('REAP_STALE_AFTER_MINUTES', env.REAP_STALE_AFTER_MINUTES, 20, 10, 1440),
    batchSize,
    maxPerRun,
    alertThreshold: intInRange('REAP_ALERT_THRESHOLD', env.REAP_ALERT_THRESHOLD, 100, 1, 100_000),
  };
}
