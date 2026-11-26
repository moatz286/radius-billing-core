import { describe, expect, it } from 'vitest';
import { parseReapConfig } from './reap-config.js';

const cfg = (env: Record<string, string>) => parseReapConfig(env as NodeJS.ProcessEnv);

describe('parseReapConfig', () => {
  it('defaults to closing sessions silent for 20 minutes', () => {
    expect(cfg({})).toEqual({ mode: 'on', staleAfterMinutes: 20, batchSize: 500, maxPerRun: 5000, alertThreshold: 100 });
  });
  it('reads overrides, including dry-run', () => {
    expect(cfg({ REAP_MODE: 'dry-run', REAP_STALE_AFTER_MINUTES: '45', REAP_ALERT_THRESHOLD: '10' })).toMatchObject({
      mode: 'dry-run', staleAfterMinutes: 45, alertThreshold: 10,
    });
  });
  it.each([
    [{ REAP_MODE: 'yes' }, 'REAP_MODE'],
    [{ REAP_STALE_AFTER_MINUTES: '5' }, 'REAP_STALE_AFTER_MINUTES'],
    [{ REAP_STALE_AFTER_MINUTES: 'soon' }, 'REAP_STALE_AFTER_MINUTES'],
    [{ REAP_BATCH_SIZE: '5' }, 'REAP_BATCH_SIZE'],
    [{ REAP_BATCH_SIZE: '1000', REAP_MAX_PER_RUN: '500' }, 'must not be smaller'],
    [{ REAP_ALERT_THRESHOLD: '0' }, 'REAP_ALERT_THRESHOLD'],
  ])('rejects %j', (env, message) => {
    expect(() => cfg(env)).toThrow(message);
  });
});
