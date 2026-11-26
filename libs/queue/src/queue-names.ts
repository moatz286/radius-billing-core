/** BullMQ queue names, shared by whoever enqueues and whoever processes. */
export const QUEUES = {
  PARTITION_UPKEEP: 'partition-upkeep',
} as const;

export const PARTITION_UPKEEP_SCHEDULER_ID = 'radacct-partition-upkeep-daily';

export interface PartitionUpkeepJobData {
  /** How many months ahead of the current month to keep partitions for. */
  monthsAhead: number;
}
