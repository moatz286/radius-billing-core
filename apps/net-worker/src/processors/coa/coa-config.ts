export interface CoaConfig {
  pollMs: number;
  batchSize: number;
  maxAttempts: number;
  timeoutMs: number;
  port: number;
}

function intInRange(name: string, raw: string | undefined, def: number, min: number, max: number): number {
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  return n;
}

export function parseCoaConfig(env: NodeJS.ProcessEnv): CoaConfig {
  return {
    pollMs: intInRange('NET_WORKER_POLL_MS', env.NET_WORKER_POLL_MS, 2000, 200, 60_000),
    batchSize: intInRange('NET_WORKER_BATCH', env.NET_WORKER_BATCH, 20, 1, 500),
    maxAttempts: intInRange('NET_WORKER_MAX_ATTEMPTS', env.NET_WORKER_MAX_ATTEMPTS, 5, 1, 20),
    timeoutMs: intInRange('COA_TIMEOUT_MS', env.COA_TIMEOUT_MS, 3000, 200, 30_000),
    port: intInRange('COA_PORT', env.COA_PORT, 3799, 1, 65_535),
  };
}
