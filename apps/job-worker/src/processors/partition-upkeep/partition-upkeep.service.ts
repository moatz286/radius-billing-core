import { Injectable, Logger } from '@nestjs/common';
import {
  DatabaseService,
  ensureRadacctPartitions,
  partitionAlerts,
  type PartitionUpkeepResult,
} from '@app/database';
import { UnrecoverableError } from 'bullmq';

/** Thrown when upkeep ran but the table is unhealthy. Not retried: running it
 *  again would not fix missing history, a person has to look. */
export class PartitionUpkeepAlert extends UnrecoverableError {
  constructor(
    readonly alerts: string[],
    readonly result: PartitionUpkeepResult,
  ) {
    super(alerts.join(' '));
    this.name = 'PartitionUpkeepAlert';
  }
}

@Injectable()
export class PartitionUpkeepService {
  private readonly logger = new Logger(PartitionUpkeepService.name);

  constructor(private readonly db: DatabaseService) {}

  /**
   * Creates the radacct partitions ahead of time. Failing the job on an
   * unhealthy table is the alert: it shows up in BullMQ's failed set and in
   * the error telemetry.
   */
  async run(monthsAhead: number): Promise<PartitionUpkeepResult> {
    const result = await ensureRadacctPartitions(this.db, { monthsAhead });
    if (result.skipped) {
      this.logger.log('Another instance is running partition upkeep; skipped.');
      return result;
    }
    this.logger.log(
      `radacct partitions: created ${result.created}, newest ${result.latestMonth} (${result.monthsAhead} month(s) ahead), default partition rows ${result.defaultRows}.`,
    );
    const alerts = partitionAlerts(result);
    if (alerts.length > 0) {
      for (const a of alerts) this.logger.error(a);
      throw new PartitionUpkeepAlert(alerts, result);
    }
    return result;
  }
}
