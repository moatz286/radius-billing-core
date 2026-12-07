import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '@app/database';
import { enforceSubscriberQuota, purgeExpiredSubscribers, runVoucherLifecycle, suspendDebtors, type LifecycleReport } from '@app/radius';
import { parseLifecycleConfig } from './lifecycle-config.js';

@Injectable()
export class VoucherLifecycleService {
  private readonly logger = new Logger(VoucherLifecycleService.name);

  constructor(private readonly db: DatabaseService) {}

  /** Activates, expires and depletes vouchers, repeating while a backlog remains. */
  async run(): Promise<LifecycleReport> {
    const config = parseLifecycleConfig(process.env);
    const total: LifecycleReport = { activated: 0, expired: 0, depleted: 0, subscribersExpired: 0, more: false };
    for (let round = 0; round < config.maxRounds; round++) {
      const r = await runVoucherLifecycle(this.db, { batchSize: config.batchSize, lookbackHours: config.lookbackHours });
      total.activated += r.activated;
      total.expired += r.expired;
      total.depleted += r.depleted;
      total.subscribersExpired += r.subscribersExpired;
      total.more = r.more;
      if (!r.more) break;
    }
    // The providers' own rules: once per run, not per round.
    const debt = await suspendDebtors(this.db);
    const purged = await purgeExpiredSubscribers(this.db);
    const quota = await enforceSubscriberQuota(this.db);
    if (quota.disconnected > 0) this.logger.log(`Subscribers: ${quota.disconnected} sessions ended, quota used up.`);
    if (debt.suspended > 0) this.logger.log(`Subscribers: ${debt.suspended} suspended for debt.`);
    if (purged.deleted > 0) this.logger.log(`Subscribers: ${purged.deleted} expired accounts deleted.`);
    if (total.activated + total.expired + total.depleted + total.subscribersExpired > 0) {
      this.logger.log(`Vouchers: ${total.activated} activated, ${total.expired} expired, ${total.depleted} depleted, ${total.subscribersExpired} subscriptions ended.`);
    }
    if (total.more) this.logger.warn('A voucher backlog remains; the next run continues.');
    return total;
  }
}
