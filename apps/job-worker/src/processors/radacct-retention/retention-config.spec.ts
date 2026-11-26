import { describe, expect, it } from 'vitest';
import { parseRetentionConfig } from './retention-config.js';

const cfg = (env: Record<string, string>) => parseRetentionConfig(env as NodeJS.ProcessEnv);

describe('parseRetentionConfig', () => {
  it('defaults to a harmless dry-run keeping 13 months', () => {
    expect(cfg({})).toEqual({
      mode: 'dry-run', keepMonths: 13, maxPerRun: 1, keyPrefix: 'radacct/', archive: null,
    });
  });

  it('accepts a bucket and drop mode', () => {
    expect(cfg({ RADACCT_RETENTION_MODE: 'drop', RADACCT_ARCHIVE_BUCKET: 'b', RADACCT_ARCHIVE_PREFIX: '/old/' })).toMatchObject({
      mode: 'drop', archive: { kind: 'gcs', bucket: 'b' }, keyPrefix: 'old/',
    });
  });

  it('refuses to archive or drop without somewhere to archive to', () => {
    expect(() => cfg({ RADACCT_RETENTION_MODE: 'archive' })).toThrow('needs RADACCT_ARCHIVE_BUCKET');
    expect(() => cfg({ RADACCT_RETENTION_MODE: 'drop' })).toThrow('needs RADACCT_ARCHIVE_BUCKET');
  });

  it('never accepts a keep window under 13 months, so a typo cannot delete recent data', () => {
    expect(() => cfg({ RADACCT_RETENTION_KEEP_MONTHS: '12' })).toThrow('from 13 to 120');
    expect(() => cfg({ RADACCT_RETENTION_KEEP_MONTHS: '1' })).toThrow();
    expect(cfg({ RADACCT_RETENTION_KEEP_MONTHS: '24' }).keepMonths).toBe(24);
  });

  it('rejects unknown modes and bad numbers', () => {
    expect(() => cfg({ RADACCT_RETENTION_MODE: 'delete' })).toThrow('must be off, dry-run');
    expect(() => cfg({ RADACCT_RETENTION_MAX_PER_RUN: '0' })).toThrow();
    expect(() => cfg({ RADACCT_RETENTION_MAX_PER_RUN: 'abc' })).toThrow();
  });

  it('allows a local archive directory only outside production', () => {
    expect(cfg({ RADACCT_RETENTION_MODE: 'archive', RADACCT_ARCHIVE_DIR: '/tmp/a' }).archive).toEqual({ kind: 'dir', dir: '/tmp/a' });
    expect(() => cfg({ NODE_ENV: 'production', RADACCT_ARCHIVE_DIR: '/tmp/a' })).toThrow('development only');
  });

  it('prefers the bucket when both are set', () => {
    expect(cfg({ RADACCT_ARCHIVE_BUCKET: 'b', RADACCT_ARCHIVE_DIR: '/tmp/a' }).archive).toEqual({ kind: 'gcs', bucket: 'b' });
  });
});
