import { describe, expect, it } from 'vitest';
import { parseProbeConfig } from './probe-config.js';

const cfg = (env: Record<string, string>) => parseProbeConfig(env as NodeJS.ProcessEnv);

describe('parseProbeConfig', () => {
  it('defaults to a probe a minute, 5 s per router, 10 at a time, over TLS', () => {
    expect(cfg({})).toEqual({ intervalMs: 60_000, timeoutMs: 5000, concurrency: 10, tls: true });
  });
  it('reads overrides', () => {
    expect(cfg({ PROBE_INTERVAL_MS: '30000', ROUTEROS_TLS: 'false' })).toMatchObject({ intervalMs: 30_000, tls: false });
  });
  it.each([
    [{ PROBE_INTERVAL_MS: '100' }, 'PROBE_INTERVAL_MS'],
    [{ PROBE_TIMEOUT_MS: 'slow' }, 'PROBE_TIMEOUT_MS'],
    [{ PROBE_CONCURRENCY: '0' }, 'PROBE_CONCURRENCY'],
    [{ ROUTEROS_TLS: 'maybe' }, 'ROUTEROS_TLS'],
  ])('rejects %j', (env, name) => {
    expect(() => cfg(env)).toThrow(name);
  });
});
