import { describe, expect, it } from 'vitest';
import { parseRollupConfig } from './rollup-config.js';

const cfg = (env: Record<string, string>) => parseRollupConfig(env as NodeJS.ProcessEnv);

describe('parseRollupConfig', () => {
  it('defaults to a 3-day lookback and 62 days of backfill per run', () => {
    expect(cfg({})).toEqual({ lookbackDays: 3, maxBackfillDays: 62 });
  });
  it('reads overrides', () => {
    expect(cfg({ USAGE_ROLLUP_LOOKBACK_DAYS: '7', USAGE_ROLLUP_MAX_BACKFILL_DAYS: '400', USAGE_ROLLUP_EARLIEST_DAY: '2026-06-01' }))
      .toEqual({ lookbackDays: 7, maxBackfillDays: 400, earliestDay: '2026-06-01' });
  });
  it.each([
    [{ USAGE_ROLLUP_LOOKBACK_DAYS: '0' }, 'USAGE_ROLLUP_LOOKBACK_DAYS'],
    [{ USAGE_ROLLUP_LOOKBACK_DAYS: '15' }, 'USAGE_ROLLUP_LOOKBACK_DAYS'],
    [{ USAGE_ROLLUP_MAX_BACKFILL_DAYS: '401' }, 'USAGE_ROLLUP_MAX_BACKFILL_DAYS'],
    [{ USAGE_ROLLUP_MAX_BACKFILL_DAYS: 'many' }, 'USAGE_ROLLUP_MAX_BACKFILL_DAYS'],
    [{ USAGE_ROLLUP_EARLIEST_DAY: '06/01/2026' }, 'USAGE_ROLLUP_EARLIEST_DAY'],
    [{ USAGE_ROLLUP_EARLIEST_DAY: '2026-13-45' }, 'USAGE_ROLLUP_EARLIEST_DAY'],
  ])('rejects %j', (env, name) => {
    expect(() => cfg(env)).toThrow(name);
  });
});
