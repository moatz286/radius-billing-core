import { describe, expect, it } from 'vitest';
import { parseCoaConfig } from './coa-config.js';

const cfg = (env: Record<string, string>) => parseCoaConfig(env as NodeJS.ProcessEnv);

describe('parseCoaConfig', () => {
  it('defaults to polling every 2 s, 5 tries, a 3 s reply wait and the standard port', () => {
    expect(cfg({})).toEqual({ pollMs: 2000, batchSize: 20, maxAttempts: 5, timeoutMs: 3000, port: 3799 });
  });
  it('reads overrides', () => {
    expect(cfg({ NET_WORKER_POLL_MS: '500', COA_PORT: '1700' })).toMatchObject({ pollMs: 500, port: 1700 });
  });
  it.each([
    [{ NET_WORKER_POLL_MS: '10' }, 'NET_WORKER_POLL_MS'],
    [{ NET_WORKER_BATCH: '0' }, 'NET_WORKER_BATCH'],
    [{ COA_PORT: '70000' }, 'COA_PORT'],
    [{ COA_TIMEOUT_MS: 'slow' }, 'COA_TIMEOUT_MS'],
  ])('rejects %j', (env, name) => {
    expect(() => cfg(env)).toThrow(name);
  });
});
