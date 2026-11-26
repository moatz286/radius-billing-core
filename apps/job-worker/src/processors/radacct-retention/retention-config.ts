import type { RetentionMode } from '@app/database';

export type ArchiveTarget = { kind: 'gcs'; bucket: string } | { kind: 'dir'; dir: string };

export interface RetentionConfig {
  /** 'off' disables the job entirely; the rest are RetentionMode. */
  mode: RetentionMode | 'off';
  keepMonths: number;
  maxPerRun: number;
  keyPrefix: string;
  archive: ArchiveTarget | null;
}

/** The blueprint keeps 13 months online. Environment config cannot go lower. */
export const MIN_KEEP_MONTHS = 13;

function intInRange(name: string, raw: string | undefined, def: number, min: number, max: number): number {
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  }
  return n;
}

/**
 * Reads the retention settings. Deleting data is opt-in: the default is
 * dry-run, which only reports what it would do.
 */
export function parseRetentionConfig(env: NodeJS.ProcessEnv): RetentionConfig {
  const rawMode = env.RADACCT_RETENTION_MODE || 'dry-run';
  if (!['off', 'dry-run', 'archive', 'drop'].includes(rawMode)) {
    throw new Error('RADACCT_RETENTION_MODE must be off, dry-run, archive or drop.');
  }
  const mode = rawMode as RetentionConfig['mode'];

  let archive: ArchiveTarget | null = null;
  if (env.RADACCT_ARCHIVE_BUCKET) {
    archive = { kind: 'gcs', bucket: env.RADACCT_ARCHIVE_BUCKET };
  } else if (env.RADACCT_ARCHIVE_DIR) {
    if (env.NODE_ENV === 'production') {
      // Cloud Run's disk disappears with the instance: "archived" data would be gone.
      throw new Error('RADACCT_ARCHIVE_DIR is for development only; set RADACCT_ARCHIVE_BUCKET in production.');
    }
    archive = { kind: 'dir', dir: env.RADACCT_ARCHIVE_DIR };
  }
  if ((mode === 'archive' || mode === 'drop') && !archive) {
    throw new Error(`RADACCT_RETENTION_MODE=${mode} needs RADACCT_ARCHIVE_BUCKET.`);
  }

  return {
    mode,
    keepMonths: intInRange('RADACCT_RETENTION_KEEP_MONTHS', env.RADACCT_RETENTION_KEEP_MONTHS, MIN_KEEP_MONTHS, MIN_KEEP_MONTHS, 120),
    maxPerRun: intInRange('RADACCT_RETENTION_MAX_PER_RUN', env.RADACCT_RETENTION_MAX_PER_RUN, 1, 1, 10),
    keyPrefix: (env.RADACCT_ARCHIVE_PREFIX ?? 'radacct/').replace(/^\/+/, ''),
    archive,
  };
}
