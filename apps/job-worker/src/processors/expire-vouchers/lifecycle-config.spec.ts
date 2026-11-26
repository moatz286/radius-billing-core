import { describe, expect, it } from 'vitest';
import { parseLifecycleConfig } from './lifecycle-config.js';

const cfg = (env: Record<string, string>) => parseLifecycleConfig(env as NodeJS.ProcessEnv);

describe('parseLifecycleConfig', () => {
  it('defaults to 500 per batch, a 48 hour lookback and 10 rounds', () => {
    expect(cfg({})).toEqual({ batchSize: 500, lookbackHours: 48, maxRounds: 10 });
  });
  it('reads overrides', () => {
    expect(cfg({ VOUCHER_LIFECYCLE_BATCH: '100', VOUCHER_LIFECYCLE_LOOKBACK_HOURS: '72' })).toMatchObject({ batchSize: 100, lookbackHours: 72 });
  });
  it.each([
    [{ VOUCHER_LIFECYCLE_BATCH: '5' }, 'VOUCHER_LIFECYCLE_BATCH'],
    [{ VOUCHER_LIFECYCLE_LOOKBACK_HOURS: '0' }, 'VOUCHER_LIFECYCLE_LOOKBACK_HOURS'],
    [{ VOUCHER_LIFECYCLE_MAX_ROUNDS: 'lots' }, 'VOUCHER_LIFECYCLE_MAX_ROUNDS'],
  ])('rejects %j', (env, name) => {
    expect(() => cfg(env)).toThrow(name);
  });
});
