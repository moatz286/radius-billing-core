/** BullMQ queue names, shared by whoever enqueues and whoever processes. */
export const QUEUES = {
  PARTITION_UPKEEP: 'partition-upkeep',
  RADACCT_RETENTION: 'radacct-retention',
  ROLLUP_USAGE: 'rollup-usage',
  REAP_SESSIONS: 'reap-sessions',
  VOUCHER_LIFECYCLE: 'voucher-lifecycle',
} as const;

export const PARTITION_UPKEEP_SCHEDULER_ID = 'radacct-partition-upkeep-daily';

export interface PartitionUpkeepJobData {
  /** How many months ahead of the current month to keep partitions for. */
  monthsAhead: number;
}

export const RADACCT_RETENTION_SCHEDULER_ID = 'radacct-retention-daily';

export const ROLLUP_USAGE_SCHEDULER_ID = 'usage-rollup-daily';

export const REAP_SESSIONS_SCHEDULER_ID = 'reap-sessions-every-5-min';

export const VOUCHER_LIFECYCLE_SCHEDULER_ID = 'voucher-lifecycle-every-minute';
