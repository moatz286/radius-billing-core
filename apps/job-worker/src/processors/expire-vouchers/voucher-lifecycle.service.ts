import { Injectable, Logger } from '@nestjs/common';
import { SecretBox } from '@app/crypto';
import { DatabaseService } from '@app/database';
import { queueReminders, sendPendingMessages } from '@app/messaging';
import { applySpeedPolicies, runProviderBilling, autoRenewSubscribers, enforceSubscriberQuota, purgeExpiredSubscribers, purgeTrash, runVoucherLifecycle, suspendDebtors, type LifecycleReport } from '@app/radius';
import { parseLifecycleConfig } from './lifecycle-config.js';

@Injectable()
export class VoucherLifecycleService {
  private readonly logger = new Logger(VoucherLifecycleService.name);

  constructor(private readonly db: DatabaseService) {}

  /** Activates, expires and depletes vouchers, repeating while a backlog remains. */
  async run(): Promise<LifecycleReport> {
    const config = parseLifecycleConfig(process.env);
    const total: LifecycleReport = { activated: 0, expired: 0, depleted: 0, subscribersExpired: 0, more: false };
    // First, so a customer who pays by balance is renewed before the same run would end the period.
    const auto = await autoRenewSubscribers(this.db);
    if (auto.renewed + auto.failed > 0) this.logger.log(`Subscribers: ${auto.renewed} renewed automatically, ${auto.failed} refused.`);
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
    const trash = await purgeTrash(this.db);
    if (trash.deleted > 0) this.logger.log(`Subscribers: ${trash.deleted} removed from the trash for good.`);
    const speed = await applySpeedPolicies(this.db);
    if (speed.windowsChanged + speed.throttled + speed.released > 0) this.logger.log(`Speeds: ${speed.windowsChanged} plan(s) changed by a window, ${speed.throttled} slowed by fair use, ${speed.released} back to full speed.`);
    const quota = await enforceSubscriberQuota(this.db);
    if (quota.disconnected > 0) this.logger.log(`Subscribers: ${quota.disconnected} sessions ended, quota used up.`);
    if (debt.suspended > 0) this.logger.log(`Subscribers: ${debt.suspended} suspended for debt.`);
    if (purged.deleted > 0) this.logger.log(`Subscribers: ${purged.deleted} expired accounts deleted.`);
    if (total.activated + total.expired + total.depleted + total.subscribersExpired > 0) {
      this.logger.log(`Vouchers: ${total.activated} activated, ${total.expired} expired, ${total.depleted} depleted, ${total.subscribersExpired} subscriptions ended.`);
    }
    await this.providerBilling();
    await this.reminders();
    if (total.more) this.logger.warn('A voucher backlog remains; the next run continues.');
    return total;
  }

  /** The platform's own billing of providers: invoices due soon, and suspension of those who have not paid. Never stops the lifecycle. */
  private async providerBilling(): Promise<void> {
    try {
      const r = await runProviderBilling(this.db);
      if (r.issued + r.suspended > 0) this.logger.log(`Provider billing: ${r.issued} invoice(s) issued, ${r.suspended} provider(s) suspended for non-payment.`);
    } catch (e) {
      this.logger.error(`Provider billing failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Customer reminders: queue what is due, send what is waiting. A failure here never stops the lifecycle. */
  private async reminders(): Promise<void> {
    try {
      const key = process.env.SECRET_ENCRYPTION_KEY;
      const queued = await queueReminders(this.db);
      const sent = await sendPendingMessages(this.db, { box: key ? new SecretBox(key) : null });
      if (queued.queued + sent.sent + sent.failed + sent.retrying + sent.skipped > 0) {
        this.logger.log(`Reminders: ${queued.queued} queued, ${sent.sent} sent, ${sent.retrying} to retry, ${sent.failed} failed, ${sent.skipped} skipped.`);
      }
    } catch (e) {
      this.logger.error(`Reminders failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
