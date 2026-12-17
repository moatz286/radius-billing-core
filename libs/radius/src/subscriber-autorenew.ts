import { Prisma, type PrismaClient } from '@app/database';
import { alignToHour, readSubscriberPolicy } from './subscriber-policy.js';
import { resetUsage, setExpiration, unblockVouchers } from './provision.js';

/** After a refusal (empty wallet, retired plan) the same subscriber is not retried for this long. */
const RETRY_AFTER_MS = 30 * 60_000;

export interface AutoRenewOptions {
  now?: Date;
  batchSize?: number;
}

export interface AutoRenewReport {
  renewed: number;
  /** Subscribers who asked for it but whose balance is below the plan price. */
  short: number;
  /** Refused for another reason: the reseller's wallet, a retired plan. */
  failed: number;
}

interface Due {
  id: string;
  tenantId: string;
  resellerId: string | null;
  username: string;
  planId: string;
  expiresAt: Date | null;
  activatedAt: Date | null;
  price: Prisma.Decimal;
  validitySeconds: number;
  planCode: string;
}

const money = (d: Prisma.Decimal) => d.toFixed(2);
const SALE_ROUNDING = Prisma.Decimal.ROUND_HALF_UP;

/**
 * Renews, from their own balance, the subscribers who asked for it and whose period has ended: one period of the plan they are on.
 * It never takes a customer into debt. Their reseller's wallet is charged at cost, as for a manual renewal. A refusal is written on
 * the subscriber (`autoRenewError`) and the account then ends normally.
 */
export async function autoRenewSubscribers(db: PrismaClient, o: AutoRenewOptions = {}): Promise<AutoRenewReport> {
  const now = o.now ?? new Date();
  const retryBefore = new Date(now.getTime() - RETRY_AFTER_MS);
  const report: AutoRenewReport = { renewed: 0, short: 0, failed: 0 };

  // Remember who is short, once, so the screen can say why they lapsed. These are not retried: a top-up makes them due.
  const short = await db.$executeRaw`
    UPDATE "Subscriber" s SET "autoRenewError" = 'BALANCE_INSUFFICIENT', "autoRenewFailedAt" = ${now}
    FROM "Plan" p
    WHERE p.id = s."planId" AND s."autoRenew" AND s.status IN ('ACTIVE', 'EXPIRED') AND s."expiresAt" <= ${now}
      AND s.balance < p.price AND s."autoRenewError" IS DISTINCT FROM 'BALANCE_INSUFFICIENT'`;
  report.short = short;

  const due = await db.$queryRaw<Due[]>`
    SELECT s.id, s."tenantId", s."resellerId", s.username, s."planId", s."expiresAt", s."activatedAt",
           p.price, p."validitySeconds", p.code AS "planCode"
    FROM "Subscriber" s JOIN "Plan" p ON p.id = s."planId"
    WHERE s."autoRenew" AND s.status IN ('ACTIVE', 'EXPIRED') AND s."expiresAt" <= ${now}
      AND s.balance >= p.price AND p."isActive"
      AND (s."autoRenewFailedAt" IS NULL OR s."autoRenewFailedAt" < ${retryBefore} OR s."autoRenewError" = 'BALANCE_INSUFFICIENT')
    ORDER BY s."expiresAt" ASC
    LIMIT ${o.batchSize ?? 200}`;

  // A retired plan is a refusal too; the query above skips those so they are marked here.
  await db.$executeRaw`
    UPDATE "Subscriber" s SET "autoRenewError" = 'PLAN_INACTIVE', "autoRenewFailedAt" = ${now}
    FROM "Plan" p
    WHERE p.id = s."planId" AND s."autoRenew" AND s.status IN ('ACTIVE', 'EXPIRED') AND s."expiresAt" <= ${now}
      AND NOT p."isActive" AND s."autoRenewError" IS DISTINCT FROM 'PLAN_INACTIVE'`;

  for (const sub of due) {
    const key = `subscription:auto:${sub.id}:${sub.expiresAt?.toISOString() ?? 'none'}`;
    try {
      const done = await db.$transaction(async (tx) => {
        // Re-check under the row lock: a top-up, a manual renewal or a disable may have happened since the query.
        const [row] = await tx.$queryRaw<{ balance: Prisma.Decimal }[]>`
          SELECT balance FROM "Subscriber" WHERE id = ${sub.id}::uuid AND "autoRenew" AND status IN ('ACTIVE', 'EXPIRED') AND "expiresAt" <= ${now} FOR UPDATE`;
        if (!row || new Prisma.Decimal(row.balance).lt(sub.price)) return false;
        const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: sub.tenantId }, select: { settings: true } });
        const policy = readSubscriberPolicy(tenant.settings);
        const expiresAt = alignToHour(new Date(now.getTime() + sub.validitySeconds * 1000), policy.expiryHour);

        let walletCost = new Prisma.Decimal(0);
        let discountPct = new Prisma.Decimal(0);
        let walletAfter: Prisma.Decimal | null = null;
        if (sub.resellerId) {
          const reseller = await tx.reseller.findUniqueOrThrow({ where: { id: sub.resellerId } });
          discountPct = reseller.discountPct;
          walletCost = sub.price.mul(new Prisma.Decimal(100).minus(discountPct)).div(100).toDecimalPlaces(2, SALE_ROUNDING);
          [{ balance: walletAfter }] = await tx.$queryRaw<{ balance: Prisma.Decimal }[]>`UPDATE "Reseller" SET balance = balance - ${walletCost} WHERE id = ${sub.resellerId}::uuid RETURNING balance`;
        }
        const usageBefore = await resetUsage(tx, sub.username);
        const [{ balance: after }] = await tx.$queryRaw<{ balance: Prisma.Decimal }[]>`
          UPDATE "Subscriber" SET balance = balance - ${sub.price},
            "debtSince" = CASE WHEN balance - ${sub.price} < 0 THEN COALESCE("debtSince", now()) ELSE NULL END
          WHERE id = ${sub.id}::uuid RETURNING balance`;
        const trx = await tx.transaction.create({
          data: {
            tenantId: sub.tenantId, resellerId: sub.resellerId, type: 'SUBSCRIPTION', status: 'SUCCEEDED',
            amount: (sub.resellerId ? walletCost : sub.price).negated(), balanceAfter: walletAfter, subscriberId: sub.id,
            idempotencyKey: key, createdBy: null, shiftId: null,
            meta: {
              subscriberUsername: sub.username, unitPrice: money(sub.price), discountPct: money(discountPct), retailTotal: money(sub.price),
              walletCost: money(walletCost), direct: !sub.resellerId, planId: sub.planId, planCode: sub.planCode, periods: 1, auto: true,
              previousExpiresAt: sub.expiresAt?.toISOString() ?? null, expiresAt: expiresAt.toISOString(),
              usageBefore: { seconds: usageBefore.closedSeconds, bytes: Number(usageBefore.closedOctets) },
              payment: { method: 'BALANCE', balanceAfter: money(new Prisma.Decimal(after)) },
            } as Prisma.InputJsonObject,
          },
        });
        await tx.subscriberEntry.create({ data: { tenantId: sub.tenantId, subscriberId: sub.id, kind: 'RENEWAL', amount: sub.price.negated(), balanceAfter: new Prisma.Decimal(after), transactionId: trx.id, idempotencyKey: `entry:${key}`, note: 'auto-renew', createdBy: null } });
        await tx.subscriber.update({ where: { id: sub.id }, data: { status: 'ACTIVE', expiresAt, activatedAt: sub.activatedAt ?? now, autoRenewError: null, autoRenewFailedAt: null } });
        await setExpiration(tx, [sub.username], expiresAt);
        await unblockVouchers(tx, [sub.username]);
        await tx.auditLog.create({ data: { tenantId: sub.tenantId, actor: 'system', action: 'subscriber.auto-renew', entity: 'Subscriber', entityId: sub.id, meta: { expiresAt: expiresAt.toISOString(), total: money(sub.price) } } });
        return true;
      });
      if (done) report.renewed += 1;
    } catch (e) {
      const message = String((e as Error)?.message);
      if (message.includes('Transaction_idempotencyKey_key') || (e as { code?: string }).code === 'P2002') continue; // this period was already renewed
      const reason = message.includes('reseller_balance_within_credit') ? 'WALLET_INSUFFICIENT' : 'ERROR';
      report.failed += 1;
      await db.subscriber.update({ where: { id: sub.id }, data: { autoRenewError: reason, autoRenewFailedAt: now } }).catch(() => undefined);
    }
  }
  return report;
}
