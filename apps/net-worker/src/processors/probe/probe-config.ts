export interface ProbeConfig {
  intervalMs: number;
  timeoutMs: number;
  concurrency: number;
  tls: boolean;
}

function intInRange(name: string, raw: string | undefined, def: number, min: number, max: number): number {
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  return n;
}

export function parseProbeConfig(env: NodeJS.ProcessEnv): ProbeConfig {
  const tls = env.ROUTEROS_TLS ?? 'true';
  if (tls !== 'true' && tls !== 'false') throw new Error('ROUTEROS_TLS must be true or false.');
  return {
    intervalMs: intInRange('PROBE_INTERVAL_MS', env.PROBE_INTERVAL_MS, 60_000, 5000, 3_600_000),
    timeoutMs: intInRange('PROBE_TIMEOUT_MS', env.PROBE_TIMEOUT_MS, 5000, 500, 60_000),
    concurrency: intInRange('PROBE_CONCURRENCY', env.PROBE_CONCURRENCY, 10, 1, 100),
    tls: tls === 'true',
  };
}
