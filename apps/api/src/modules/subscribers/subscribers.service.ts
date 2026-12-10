import { randomInt } from 'node:crypto';
import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService, Prisma, type Plan, type Subscriber, type SubscriberEntryKind } from '@app/database';
import { ATTR, FUP_SUFFIX, TRASH_RETENTION_DAYS, alignToHour, blockVouchers, deprovisionVouchers, enqueueDisconnects, provisionSubscriber, readSubscriberPolicy, resetUsage, setExpiration, setMac, setStaticIp, setSubscriberGroup, setSubscriberPassword, unblockVouchers } from '@app/radius';
import { CodedHttpException, ErrorCode, conflict } from '../../common/api-error.js';
import { isUniqueViolation } from '../../common/db-errors.js';
import { mayDo, type Permission } from '../../common/permissions.js';
import { Decimal, fmt, saleTotal } from '../../common/money.js';
import { pageOf } from '../../common/pagination.js';
import { resellerScope, tenantScope, tenantWhere } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { PlansService } from '../plans/plans.service.js';
import { InsufficientFundsException } from '../wallet/wallet.service.js';
import { BULK_MAX, type Bulk, type CreateSubscriber, type BuyAddOn, type EntryBody, type LedgerQuery, type QuotaBody, type UsageBody, type ListSubscribers, type PasswordBody, type Renew, type SetExpiry, type SummarySubscribers, type TrashAction, type TrashList, type UpdateSubscriber } from './subscribers.schemas.js';
import { TenantLimitsService } from '../tenant-limits/tenant-limits.js';

const DAY_MS = 86_400_000;
const ONLINE_WINDOW = "interval '2 hours'";
/** No 0/o, 1/l/i: a password read out over the phone. */
const PASSWORD_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
export const newSubscriberPassword = () => Array.from({ length: 8 }, () => PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)]).join('');

interface ChargeMeta {
  kind?: 'ADDON';
  retailTotal?: string;
  extraMiB?: number | null;
  extraSeconds?: number | null;
  previousExpiresAt?: string | null;
  expiresAt?: string;
  previousPlanId?: string;
  usageBefore?: { seconds: number; bytes: number };
  payment?: { method: string };
}

interface Live {
  seconds: number;
  octets: string;
  lastSessionAt: Date | null;
  online: boolean;
}
interface Names {
  plans: Map<string, { code: string; name: string; dataMiB: bigint | null; uptimeSeconds: number | null }>;
  resellers: Map<string, string>;
  groups: Map<string, string>;
  live: Map<string, Live>;
}

/**
 * What is left of this period's plan caps. Usage counts finished sessions. `remaining` can exceed the cap when extra quota was granted,
 * and is null when the plan has no cap.
 */
function quotaOf(plan: { dataMiB: bigint | null; uptimeSeconds: number | null } | undefined, live: Live) {
  const closedBytes = BigInt(live.octets);
  const capBytes = plan?.dataMiB != null ? plan.dataMiB * 1048576n : null;
  return {
    data: { capBytes: capBytes === null ? null : Number(capBytes), usedBytes: Number(closedBytes > 0n ? closedBytes : 0n), remainingBytes: capBytes === null ? null : Number(capBytes - closedBytes > 0n ? capBytes - closedBytes : 0n) },
    time: { capSeconds: plan?.uptimeSeconds ?? null, usedSeconds: Math.max(0, live.seconds), remainingSeconds: plan?.uptimeSeconds == null ? null : Math.max(0, plan.uptimeSeconds - live.seconds) },
  };
}

export function presentSubscriber(s: Subscriber, names?: Names, now = new Date()) {
  const live = names?.live.get(s.username);
  return {
    id: s.id,
    username: s.username,
    fullName: s.fullName,
    phone: s.phone,
    address: s.address,
    notes: s.notes,
    service: s.service,
    status: s.status,
    planId: s.planId,
    planCode: names?.plans.get(s.planId)?.code ?? null,
    planName: names?.plans.get(s.planId)?.name ?? null,
    resellerId: s.resellerId,
    groupId: s.groupId,
    groupName: s.groupId ? (names?.groups.get(s.groupId) ?? null) : null,
    resellerName: s.resellerId ? (names?.resellers.get(s.resellerId) ?? null) : null,
    staticIp: s.staticIp,
    boundMac: s.boundMac,
    activatedAt: s.activatedAt,
    expiresAt: s.expiresAt,
    /** Credit when positive, debt when negative. */
    balance: s.balance.toFixed(2),
    debtSince: s.debtSince,
    /** Why a DISABLED account is locked: an admin did it, or the provider's debt policy. */
    disabledReason: s.status === 'DISABLED' ? s.disabledReason : null,
    autoRenew: s.autoRenew,
    /** Why the last automatic renewal did not happen: BALANCE_INSUFFICIENT, WALLET_INSUFFICIENT, PLAN_INACTIVE or ERROR. */
    autoRenewError: s.autoRenew ? s.autoRenewError : null,
    /** Whole days until the paid period ends (0 on the last day, negative once past); null before the first activation. */
    daysLeft: s.expiresAt ? Math.ceil((s.expiresAt.getTime() - now.getTime()) / DAY_MS) : null,
    createdAt: s.createdAt,
    ...(s.trashedAt && { trashedAt: s.trashedAt }),
    ...(live && { online: live.online, usage: { seconds: live.seconds, bytes: Number(live.octets), lastSessionAt: live.lastSessionAt }, quota: quotaOf(names?.plans.get(s.planId), live) }),
  };
}

export function presentEntry(e: { id: string; kind: SubscriberEntryKind; amount: Decimal; balanceAfter: Decimal; note: string | null; transactionId: string | null; shiftId: string | null; method: string | null; createdBy: string | null; createdAt: Date }) {
  return { id: e.id, kind: e.kind, amount: e.amount.toFixed(2), balanceAfter: e.balanceAfter.toFixed(2), note: e.note, method: e.method, transactionId: e.transactionId, shiftId: e.shiftId, createdBy: e.createdBy, createdAt: e.createdAt };
}

type Charge = { transactionId: string; total: string; retailTotal: string; tender: { method: 'CASH'; received: string; change: string } | null; balance: string | null; shiftId: string | null };

@Injectable()
export class SubscribersService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly limits: TenantLimitsService,
    private readonly plans: PlansService,
  ) {}

  // ---- create ------------------------------------------------------------------------------------------------

  /**
   * Adds a customer. With `activate` (the default) the first period is charged like a sale and starts now; the response
   * carries the password, which is shown only here (or from a password reset). Without it the login stays closed.
   */
  async create(user: AuthUser, input: CreateSubscriber, key: string | undefined) {
    const own = resellerScope(user);
    const plan = await this.plans.find(user, input.planId);
    if (!plan.isActive) throw new NotFoundException('Plan not found');
    const tenantId = tenantScope(user, input.tenantId);
    if (plan.tenantId !== tenantId) throw new NotFoundException('Plan not found');
    if (own && input.resellerId && input.resellerId !== own) throw new ForbiddenException('A reseller adds only their own subscribers');
    const resellerId = own ?? input.resellerId ?? null;
    const groupId = input.groupId ?? null;
    if (groupId) await this.groupOf(tenantId, groupId);
    if (resellerId && !(await this.db.reseller.findFirst({ where: { id: resellerId, tenantId, isActive: true } }))) throw new NotFoundException('Reseller not found');

    await this.limits.assertRoom(tenantId, 'subscribers', 1);
    const idempotencyKey = input.activate ? `subscription:create:${own ?? user.id}:${requireKey(key)}` : null;
    if (idempotencyKey) {
      const replay = await this.replayCreate(user, idempotencyKey, input);
      if (replay) return replay;
    }
    const password = input.password ?? newSubscriberPassword();
    const username = input.username;
    if (await this.db.voucher.findUnique({ where: { username }, select: { id: true } })) throw conflict(ErrorCode.SUBSCRIBER_USERNAME_TAKEN, 'This username is already in use');

    try {
      return await this.chargedTransaction(resellerId, async (tx) => {
        const sub = await tx.subscriber.create({
          data: {
            tenantId, resellerId, planId: plan.id, username, fullName: input.fullName, phone: input.phone ?? null, address: input.address ?? null,
            notes: input.notes ?? null, service: input.service, autoRenew: input.autoRenew, groupId, staticIp: input.staticIp ?? null, boundMac: input.boundMac ? normalizeMac(input.boundMac) : null,
          },
        });
        await provisionSubscriber(tx, { username, password, radiusGroup: plan.radiusGroup, staticIp: sub.staticIp, mac: sub.boundMac });
        await blockVouchers(tx, [username]); // closed until the first period is paid
        await this.audit.record({ tenantId, actor: user.id, action: 'subscriber.create', entity: 'Subscriber', entityId: sub.id, meta: { username, planId: plan.id } }, tx);
        if (!input.activate) return { subscriber: await this.present(sub, tx), password, activation: null };
        const done = await this.applyPeriod(tx, user, sub, plan, 1, undefined, idempotencyKey!);
        return { subscriber: await this.present(done.subscriber, tx), password, activation: done.charge };
      });
    } catch (e) {
      if (isUniqueViolation(e) && JSON.stringify((e as { meta?: unknown }).meta ?? {}).includes('Subscriber_username_key')) throw conflict(ErrorCode.SUBSCRIBER_USERNAME_TAKEN, 'This username is already in use');
      if (isUniqueViolation(e) && idempotencyKey) {
        const replay = await this.replayCreate(user, idempotencyKey, input);
        if (replay) return replay;
      }
      throw e;
    }
  }

  // ---- renew -------------------------------------------------------------------------------------------------

  /**
   * Buys more time. The period starts when the current one ends, or now if it already has. What was used so far stops
   * counting against the plan's time and data caps. Charged like a sale: a reseller from the wallet (with their discount),
   * an admin directly.
   */
  async renew(user: AuthUser, id: string, input: Renew, key: string) {
    const sub = await this.find(user, id);
    if (sub.status === 'DISABLED') throw conflict(ErrorCode.SUBSCRIBER_DISABLED, 'This subscriber is disabled; enable it first');
    const plan = await this.plans.find(user, input.planId ?? sub.planId);
    if (!plan.isActive || plan.tenantId !== sub.tenantId) throw new NotFoundException('Plan not found');
    const idempotencyKey = `subscription:renew:${sub.id}:${key}`;
    const replay = await this.replayRenew(sub, idempotencyKey, plan.id, input.periods);
    if (replay) return replay;
    try {
      return await this.chargedTransaction(sub.resellerId ? resellerScope(user) : null, async (tx) => {
        // Re-read under the transaction: a concurrent renewal or a disable must not be overwritten.
        const [fresh] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Subscriber" WHERE id = ${sub.id}::uuid FOR UPDATE`;
        const current = await tx.subscriber.findUniqueOrThrow({ where: { id: fresh.id } });
        if (current.status === 'DISABLED') throw conflict(ErrorCode.SUBSCRIBER_DISABLED, 'This subscriber is disabled; enable it first');
        const done = await this.applyPeriod(tx, user, current, plan, input.periods, input.tender, idempotencyKey, input.payWith ? { allowDebt: input.allowDebt } : undefined);
        return { subscriber: await this.present(done.subscriber, tx), previousExpiresAt: done.previousExpiresAt, ...done.charge };
      });
    } catch (e) {
      if (isUniqueViolation(e)) {
        const replayed = await this.replayRenew(sub, idempotencyKey, plan.id, input.periods);
        if (replayed) return replayed;
      }
      throw e;
    }
  }

  /** Charge, extend, and open the login. Runs inside the caller's transaction. */
  private async applyPeriod(tx: Prisma.TransactionClient, user: AuthUser, sub: Subscriber, plan: Plan, periods: number, tenderIn: Renew['tender'], idempotencyKey: string, fromBalance?: { allowDebt: boolean }) {
    const now = new Date();
    const previousExpiresAt = sub.expiresAt;
    // A temporary extension is not paid time: the new period counts from the real end of the paid one, and the extension is settled.
    const open = await tx.subscriberExtension.findFirst({ where: { subscriberId: sub.id, status: 'ACTIVE' } });
    const paidEnd = open ? open.previousExpiresAt : sub.expiresAt;
    if (open) await tx.subscriberExtension.update({ where: { id: open.id }, data: { status: 'SETTLED', closedAt: now } });
    const base = paidEnd && paidEnd > now ? paidEnd : now;
    const policy = readSubscriberPolicy((await tx.tenant.findUniqueOrThrow({ where: { id: sub.tenantId }, select: { settings: true } })).settings);
    const expiresAt = alignToHour(new Date(base.getTime() + plan.validitySeconds * 1000 * periods), policy.expiryHour);

    const usageBefore = await resetUsage(tx, sub.username);
    const samePlan = plan.id === sub.planId;
    const paid = await this.collect(tx, user, sub, {
      unitPrice: plan.price, quantity: periods, tender: tenderIn, fromBalance, idempotencyKey, entryKind: 'RENEWAL', what: 'renewal',
      meta: {
        planId: plan.id, planCode: plan.code, periods, previousPlanId: sub.planId,
        previousExpiresAt: previousExpiresAt?.toISOString() ?? null, expiresAt: expiresAt.toISOString(),
        usageBefore: { seconds: usageBefore.closedSeconds, bytes: Number(usageBefore.closedOctets) },
      },
    });
    const { row, total, retailTotal, tender, balance, resellerId } = paid;
    const subscriber = await tx.subscriber.update({ where: { id: sub.id }, data: { status: 'ACTIVE', expiresAt, planId: plan.id, activatedAt: sub.activatedAt ?? now } });
    await setExpiration(tx, [sub.username], expiresAt);
    await unblockVouchers(tx, [sub.username]);
    if (!samePlan) {
      await setSubscriberGroup(tx, sub.username, plan.radiusGroup);
      await enqueueDisconnects(tx, [sub.username], 'plan-changed', user.id); // reconnect on the new limits
    }
    await this.audit.record({ tenantId: sub.tenantId, actor: user.id, action: 'subscriber.renew', entity: 'Subscriber', entityId: sub.id, meta: { periods, planId: plan.id, expiresAt: expiresAt.toISOString(), total: (resellerId ? total : retailTotal).toFixed(2) } }, tx);
    const charge: Charge = { transactionId: row.id, total: total.toFixed(2), retailTotal: retailTotal.toFixed(2), tender, balance: fmt(balance), shiftId: row.shiftId };
    return { subscriber, charge, previousExpiresAt };
  }

  /**
   * Takes the money for something a subscriber buys (a renewal, an add-on) and writes the ledger row: a reseller's wallet is debited at
   * their discount, an admin sells directly; the customer pays cash (checked against the price) or from their own balance (refused
   * when short, unless `allowDebt`). Runs inside the caller's transaction, so a refusal leaves nothing behind.
   */
  private async collect(
    tx: Prisma.TransactionClient,
    user: AuthUser,
    sub: Subscriber,
    o: { unitPrice: Decimal; quantity: number; tender?: Renew['tender']; fromBalance?: { allowDebt: boolean }; idempotencyKey: string; entryKind: SubscriberEntryKind; what: string; meta: Record<string, unknown> },
  ) {
    const resellerId = sub.resellerId && user.role === 'RESELLER' ? sub.resellerId : null; // an admin's sale is direct
    const retailTotal = o.unitPrice.mul(o.quantity);
    let total = new Decimal(0);
    let balance: Decimal | null = null;
    let discountPct = new Decimal(0);
    if (resellerId) {
      const reseller = await tx.reseller.findFirstOrThrow({ where: { id: resellerId, isActive: true } });
      discountPct = reseller.discountPct;
      total = saleTotal(o.unitPrice, o.quantity, discountPct);
      [{ balance }] = await tx.$queryRaw<{ balance: Decimal }[]>`UPDATE "Reseller" SET balance = balance - ${total} WHERE id = ${resellerId}::uuid RETURNING balance`;
    }
    const tender = tenderFor(o.tender, retailTotal);
    // Paying from the customer's own balance: refused before anything is written.
    let paid: { balanceAfter: Decimal } | null = null;
    if (o.fromBalance) {
      const posted = await this.post(tx, sub, retailTotal.negated());
      if (posted.lt(0) && !o.fromBalance.allowDebt) {
        throw new CodedHttpException(HttpStatus.PAYMENT_REQUIRED, ErrorCode.SUBSCRIBER_BALANCE_INSUFFICIENT, `The balance does not cover this ${o.what}`, { available: Decimal.max(posted.plus(retailTotal), 0).toFixed(2), retailTotal: retailTotal.toFixed(2) });
      }
      paid = { balanceAfter: posted };
    }
    const [openShift] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Shift" WHERE "userId" = ${user.id}::uuid AND "closedAt" IS NULL FOR SHARE`;
    const row = await tx.transaction.create({
      data: {
        tenantId: sub.tenantId,
        resellerId,
        type: 'SUBSCRIPTION',
        status: 'SUCCEEDED',
        amount: (resellerId ? total : retailTotal).negated(),
        balanceAfter: balance,
        subscriberId: sub.id,
        idempotencyKey: o.idempotencyKey,
        createdBy: user.id,
        shiftId: openShift?.id ?? null,
        meta: {
          subscriberUsername: sub.username, unitPrice: o.unitPrice.toFixed(2), discountPct: discountPct.toFixed(2),
          retailTotal: retailTotal.toFixed(2), walletCost: total.toFixed(2), direct: !resellerId,
          ...(o.meta as object),
          ...(tender && { tender }),
          ...(paid && { payment: { method: 'BALANCE', balanceAfter: paid.balanceAfter.toFixed(2) } }),
        } as Prisma.InputJsonObject,
      },
    });
    if (paid) {
      await tx.subscriberEntry.create({ data: { tenantId: sub.tenantId, subscriberId: sub.id, kind: o.entryKind, amount: retailTotal.negated(), balanceAfter: paid.balanceAfter, transactionId: row.id, idempotencyKey: `entry:${o.idempotencyKey}`, createdBy: user.id } });
    }
    return { row, total, retailTotal, tender, balance, resellerId };
  }

  /** Runs a unit of work and turns the wallet's credit-limit constraint into the 402 the POS already understands. */
  private async chargedTransaction<T>(resellerId: string | null, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    try {
      return await this.db.$transaction(work);
    } catch (e) {
      if (resellerId && String((e as Error)?.message).includes('reseller_balance_within_credit')) {
        const r = await this.db.reseller.findUnique({ where: { id: resellerId } });
        throw new InsufficientFundsException(r ? fmt(r.balance.plus(r.creditLimit))! : '0.00');
      }
      throw e;
    }
  }

  private async replayCreate(user: AuthUser, idempotencyKey: string, input: CreateSubscriber) {
    const prior = await this.db.transaction.findUnique({ where: { idempotencyKey } });
    if (!prior) return null;
    const m = (prior.meta ?? {}) as { subscriberUsername?: string; planId?: string };
    if (m.subscriberUsername !== input.username || m.planId !== input.planId) throw conflict(ErrorCode.IDEMPOTENCY_KEY_REUSED, 'This Idempotency-Key was already used for a different request');
    const sub = prior.subscriberId ? await this.db.subscriber.findUnique({ where: { id: prior.subscriberId } }) : null;
    if (!sub) return null;
    return { subscriber: await this.present(sub, this.db), password: null, activation: this.chargeOf(prior), replayed: true };
  }

  private async replayRenew(sub: Subscriber, idempotencyKey: string, planId: string, periods: number) {
    const prior = await this.db.transaction.findUnique({ where: { idempotencyKey } });
    if (!prior) return null;
    const m = (prior.meta ?? {}) as { planId?: string; periods?: number; previousExpiresAt?: string | null };
    if (m.planId !== planId || m.periods !== periods) throw conflict(ErrorCode.IDEMPOTENCY_KEY_REUSED, 'This Idempotency-Key was already used for a different renewal');
    const current = await this.db.subscriber.findUniqueOrThrow({ where: { id: sub.id } });
    return { subscriber: await this.present(current, this.db), previousExpiresAt: m.previousExpiresAt ? new Date(m.previousExpiresAt) : null, ...this.chargeOf(prior), replayed: true };
  }

  private chargeOf(t: { id: string; balanceAfter: Decimal | null; shiftId: string | null; meta: unknown }): Charge {
    const m = (t.meta ?? {}) as { walletCost?: string; retailTotal?: string; tender?: Charge['tender'] };
    return { transactionId: t.id, total: m.walletCost ?? '0.00', retailTotal: m.retailTotal ?? '0.00', tender: m.tender ?? null, balance: fmt(t.balanceAfter), shiftId: t.shiftId };
  }

  // ---- read --------------------------------------------------------------------------------------------------

  /** The live subscribers, or with `trashed` the ones in the trash. */
  private visible(user: AuthUser, tenantId?: string, trashed = false): Prisma.SubscriberWhereInput {
    const where: Prisma.SubscriberWhereInput = { ...(tenantWhere(user, tenantId)), status: trashed ? 'TRASHED' : { not: 'TRASHED' } };
    const own = resellerScope(user);
    if (own) where.resellerId = own;
    return where;
  }

  /** What the list's filters select (shared with the bulk actions). */
  private async filtersFor(user: AuthUser, q: Omit<ListSubscribers, 'limit' | 'cursor'>): Promise<Prisma.SubscriberWhereInput> {
    const where = this.visible(user, q.tenantId);
    if (q.status) where.status = q.status;
    if (q.service) where.service = q.service;
    if (q.planId) where.planId = q.planId;
    if (q.resellerId && user.role !== 'RESELLER') where.resellerId = q.resellerId;
    if (q.q) {
      where.OR = [
        { username: { contains: q.q.toLowerCase() } },
        { fullName: { contains: q.q, mode: 'insensitive' } },
        { phone: { contains: q.q } },
      ];
    }
    if (q.groupId) where.groupId = q.groupId;
    if (q.ungrouped) where.groupId = null;
    if (q.autoRenew !== undefined) where.autoRenew = q.autoRenew;
    if (q.debtors !== undefined) where.balance = q.debtors ? { lt: 0 } : { gte: 0 };
    if (q.expiringInDays) {
      where.status = 'ACTIVE';
      where.expiresAt = { gt: new Date(), lte: new Date(Date.now() + q.expiringInDays * DAY_MS) };
    }
    if (q.online !== undefined) {
      const names = await this.onlineUsernames(where);
      where.username = q.online ? { in: names } : { notIn: names };
    }
    return where;
  }

  async list(user: AuthUser, q: ListSubscribers) {
    const where = await this.filtersFor(user, q);
    const rows = await this.db.subscriber.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const page = pageOf(rows, q.limit);
    const names = await this.namesFor(page.items, this.db);
    const now = new Date();
    return { items: page.items.map((s) => presentSubscriber(s, names, now)), nextCursor: page.nextCursor };
  }

  /** Counts for the header of the subscribers screen. */
  async summary(user: AuthUser, q: SummarySubscribers) {
    const where = this.visible(user, q.tenantId);
    const [byStatus, expiringSoon, onlineNames, owed, credit, trashed] = await Promise.all([
      this.db.subscriber.groupBy({ by: ['status'], where, _count: { _all: true } }),
      this.db.subscriber.count({ where: { ...where, status: 'ACTIVE', expiresAt: { gt: new Date(), lte: new Date(Date.now() + 3 * DAY_MS) } } }),
      this.onlineUsernames(where),
      this.db.subscriber.aggregate({ where: { ...where, balance: { lt: 0 } }, _sum: { balance: true }, _count: { _all: true } }),
      this.db.subscriber.aggregate({ where: { ...where, balance: { gt: 0 } }, _sum: { balance: true } }),
      this.db.subscriber.count({ where: { ...where, status: 'TRASHED' } }),
    ]);
    const count = (s: string) => byStatus.find((b) => b.status === s)?._count._all ?? 0;
    const counts = { pending: count('PENDING'), active: count('ACTIVE'), expired: count('EXPIRED'), disabled: count('DISABLED') };
    return { total: counts.pending + counts.active + counts.expired + counts.disabled, ...counts, online: onlineNames.length, expiringIn3Days: expiringSoon, debtors: owed._count._all, totalDebt: (owed._sum.balance ?? new Decimal(0)).negated().toFixed(2), totalCredit: (credit._sum.balance ?? new Decimal(0)).toFixed(2), inTrash: trashed };
  }

  async get(user: AuthUser, id: string) {
    const sub = await this.find(user, id);
    const [presented, sessions, renewals, slowed] = await Promise.all([
      this.present(sub, this.db),
      this.db.$queryRaw<{ id: string; started: Date; stopped: Date | null; seconds: string | null; input: string | null; output: string | null; ip: string | null; mac: string | null; nas: string; cause: string | null }[]>`
        SELECT a.radacctid::text AS id, a.acctstarttime AS started, a.acctstoptime AS stopped, a.acctsessiontime::text AS seconds,
               a.acctinputoctets::text AS input, a.acctoutputoctets::text AS output, host(a.framedipaddress) AS ip,
               a.callingstationid AS mac, host(a.nasipaddress) AS nas, a.acctterminatecause AS cause
        FROM radacct a WHERE a.username = ${sub.username} ORDER BY a.acctstarttime DESC LIMIT 10`,
      this.db.transaction.findMany({ where: { subscriberId: sub.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 10 }),
      this.db.radusergroup.findFirst({ where: { username: sub.username, groupname: { endsWith: FUP_SUFFIX } }, select: { id: true } }),
    ]);
    return {
      ...presented,
      /** True while the plan's fair-use rule has slowed this subscriber, until the next renewal or a grant of extra data. */
      throttled: !!slowed,
      recentSessions: sessions.map((r) => ({
        id: r.id, startedAt: r.started, stoppedAt: r.stopped, seconds: r.seconds === null ? null : Number(r.seconds),
        inputOctets: r.input === null ? null : Number(r.input), outputOctets: r.output === null ? null : Number(r.output),
        ip: r.ip, mac: r.mac, device: r.nas, terminateCause: r.cause,
      })),
      renewals: renewals.map((t) => {
        const m = (t.meta ?? {}) as { periods?: number; planCode?: string; expiresAt?: string };
        return { transactionId: t.id, at: t.createdAt, amount: fmt(t.amount), periods: m.periods ?? 1, planCode: m.planCode ?? null, expiresAt: m.expiresAt ?? null, createdBy: t.createdBy };
      }),
    };
  }

  // ---- change ------------------------------------------------------------------------------------------------

  async update(user: AuthUser, id: string, c: UpdateSubscriber) {
    const sub = await this.find(user, id);
    let plan: Plan | null = null;
    if (c.planId !== undefined && c.planId !== sub.planId) {
      if (user.role === 'RESELLER' || !mayDo(user, 'subscribers.adjust')) throw new ForbiddenException('Only an admin changes a plan without a sale; renew onto the new plan instead');
      plan = await this.plans.find(user, c.planId);
      if (plan.tenantId !== sub.tenantId) throw new NotFoundException('Plan not found');
    }
    const { fullName, phone, address, notes, staticIp, boundMac, resellerId } = c;
    if (resellerId !== undefined) {
      if (user.role === 'RESELLER' || !mayDo(user, 'subscribers.adjust')) throw new ForbiddenException('Only an admin hands a customer to another reseller');
      if (resellerId && !(await this.db.reseller.findFirst({ where: { id: resellerId, tenantId: sub.tenantId, isActive: true } }))) throw new NotFoundException('Reseller not found');
    }
    const data: Prisma.SubscriberUncheckedUpdateInput = { fullName, phone, address, notes, staticIp, resellerId };
    if (c.groupId) await this.groupOf(sub.tenantId, c.groupId);
    if (c.groupId !== undefined) data.groupId = c.groupId;
    if (c.autoRenew !== undefined) {
      Object.assign(data, { autoRenew: c.autoRenew, autoRenewError: null, autoRenewFailedAt: null }); // a fresh start either way
    }
    if (boundMac !== undefined) data.boundMac = boundMac === null ? null : normalizeMac(boundMac);
    if (plan) data.planId = plan.id;
    const updated = await this.db.$transaction(async (tx) => {
      const row = await tx.subscriber.update({ where: { id }, data });
      if (c.staticIp !== undefined) await setStaticIp(tx, sub.username, row.staticIp);
      if (boundMac !== undefined) await setMac(tx, sub.username, row.boundMac);
      if (plan) {
        await setSubscriberGroup(tx, sub.username, plan.radiusGroup);
        await enqueueDisconnects(tx, [sub.username], 'plan-changed', user.id);
      }
      if (c.staticIp !== undefined || boundMac !== undefined) await enqueueDisconnects(tx, [sub.username], 'settings-changed', user.id);
      await this.audit.record({ tenantId: sub.tenantId, actor: user.id, action: 'subscriber.update', entity: 'Subscriber', entityId: id, meta: { changed: Object.keys(c) } }, tx);
      return row;
    });
    return this.present(updated, this.db);
  }

  /** Locks the account: refused at login and cut off if online. Reversible with `enable`. */
  async disable(user: AuthUser, id: string) {
    const sub = await this.find(user, id);
    const updated = await this.db.$transaction(async (tx) => {
      const row = await tx.subscriber.update({ where: { id }, data: { status: 'DISABLED', disabledReason: 'ADMIN' } });
      await blockVouchers(tx, [sub.username]);
      await enqueueDisconnects(tx, [sub.username], 'subscriber-disabled', user.id);
      await this.audit.record({ tenantId: sub.tenantId, actor: user.id, action: 'subscriber.disable', entity: 'Subscriber', entityId: id }, tx);
      return row;
    });
    return this.present(updated, this.db);
  }

  /** Back to what it was: active while the paid period lasts, expired after it, pending if it was never paid. */
  async enable(user: AuthUser, id: string) {
    const sub = await this.find(user, id);
    if (sub.status !== 'DISABLED') return this.present(sub, this.db);
    const status = !sub.expiresAt ? 'PENDING' : sub.expiresAt > new Date() ? 'ACTIVE' : 'EXPIRED';
    const updated = await this.db.$transaction(async (tx) => {
      // Lifting a debt suspension by hand while the debt stands restarts the grace period, or the next run would suspend it again.
      const restartGrace = sub.disabledReason === 'DEBT' && sub.balance.lt(0);
      const row = await tx.subscriber.update({ where: { id }, data: { status, disabledReason: null, ...(restartGrace && { debtSince: new Date() }) } });
      if (status === 'ACTIVE') await unblockVouchers(tx, [sub.username]);
      await this.audit.record({ tenantId: sub.tenantId, actor: user.id, action: 'subscriber.enable', entity: 'Subscriber', entityId: id, meta: { status } }, tx);
      return row;
    });
    return this.present(updated, this.db);
  }

  /** A new password, chosen or generated. Shown only in this response; existing sessions keep running until they reconnect. */
  async resetPassword(user: AuthUser, id: string, body: PasswordBody) {
    const sub = await this.find(user, id);
    const password = body.password ?? newSubscriberPassword();
    await this.db.$transaction(async (tx) => {
      await setSubscriberPassword(tx, sub.username, password);
      await this.audit.record({ tenantId: sub.tenantId, actor: user.id, action: 'subscriber.password', entity: 'Subscriber', entityId: id }, tx);
    });
    return { id, username: sub.username, password };
  }

  /** Ends the subscriber's online sessions; the router drops them and the customer reconnects. */
  async disconnect(user: AuthUser, id: string) {
    const sub = await this.find(user, id);
    const queued = await this.db.$transaction((tx) => enqueueDisconnects(tx, [sub.username], 'admin', user.id));
    return { queued };
  }

  /** Moves the subscriber to the trash: the login is closed at once, and it can be restored for 30 days. Refused while online. */
  async remove(user: AuthUser, id: string) {
    const sub = await this.find(user, id);
    const [live] = await this.liveFor([sub.username], this.db);
    if (live?.online) throw conflict(ErrorCode.SUBSCRIBER_ONLINE, 'This subscriber is online; disconnect first');
    await this.db.$transaction(async (tx) => {
      await tx.subscriber.update({ where: { id }, data: { status: 'TRASHED', trashedAt: new Date(), trashedBy: user.id } });
      await blockVouchers(tx, [sub.username]);
      await this.audit.record({ tenantId: sub.tenantId, actor: user.id, action: 'subscriber.delete', entity: 'Subscriber', entityId: id, meta: { username: sub.username } }, tx);
    });
    return { deleted: true, inTrash: true };
  }

  // ---- trash -------------------------------------------------------------------------------------------------

  /** What was deleted and can still come back, newest first. */
  async trash(user: AuthUser, q: TrashList) {
    const where = this.visible(user, q.tenantId, true);
    if (q.q) where.OR = [{ username: { contains: q.q.toLowerCase() } }, { fullName: { contains: q.q, mode: 'insensitive' } }, { phone: { contains: q.q } }];
    const rows = await this.db.subscriber.findMany({ where, orderBy: [{ trashedAt: 'desc' }, { id: 'desc' }], take: q.limit + 1, ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}) });
    const page = pageOf(rows, q.limit);
    const names = await this.namesFor(page.items, this.db);
    const now = new Date();
    return { retentionDays: TRASH_RETENTION_DAYS, items: page.items.map((s) => ({ ...presentSubscriber(s, names, now), purgeAt: new Date(s.trashedAt!.getTime() + TRASH_RETENTION_DAYS * DAY_MS) })), nextCursor: page.nextCursor };
  }

  private async trashedIds(user: AuthUser, input: TrashAction) {
    const where = this.visible(user, input.tenantId, true);
    if (input.ids) where.id = { in: input.ids };
    const rows = await this.db.subscriber.findMany({ where, orderBy: { trashedAt: 'asc' }, take: BULK_MAX + 1 });
    if (rows.length > BULK_MAX) throw new BadRequestException(`More than ${BULK_MAX} in the trash; name them with ids`);
    return rows;
  }

  private notFoundIn(input: TrashAction, rows: Subscriber[]) {
    const have = new Set(rows.map((r) => r.id));
    return (input.ids ?? []).filter((id) => !have.has(id)).map((id) => ({ id, username: null, ok: false, code: 'NOT_FOUND', message: 'Not in the trash' }));
  }

  /** Brings subscribers back as they were: disabled if an admin had locked them, else active until their paid end or expired after it. */
  async restore(user: AuthUser, input: TrashAction) {
    const rows = await this.trashedIds(user, input);
    for (const t of new Set(rows.map((r) => r.tenantId))) await this.limits.assertRoom(t, 'subscribers', rows.filter((r) => r.tenantId === t).length);
    const results: { id: string; username: string | null; ok: boolean; code?: string; message?: string; status?: string }[] = [];
    for (const sub of rows) {
      const status = sub.disabledReason ? 'DISABLED' : !sub.expiresAt ? 'PENDING' : sub.expiresAt > new Date() ? 'ACTIVE' : 'EXPIRED';
      await this.db.$transaction(async (tx) => {
        const { count } = await tx.subscriber.updateMany({ where: { id: sub.id, status: 'TRASHED' }, data: { status, trashedAt: null, trashedBy: null } });
        if (count === 0) return;
        if (status === 'ACTIVE') await unblockVouchers(tx, [sub.username]);
        await this.audit.record({ tenantId: sub.tenantId, actor: user.id, action: 'subscriber.restore', entity: 'Subscriber', entityId: sub.id, meta: { username: sub.username, status } }, tx);
      });
      results.push({ id: sub.id, username: sub.username, ok: true, status });
    }
    results.push(...this.notFoundIn(input, rows));
    const succeeded = results.filter((r) => r.ok).length;
    return { requested: results.length, succeeded, failed: results.length - succeeded, results };
  }

  /** Deletes for good: the login goes, the ledgers and the accounting history stay. */
  async purgeTrash(user: AuthUser, input: TrashAction) {
    const rows = await this.trashedIds(user, input);
    if (rows.length > 0) {
      await this.db.$transaction(async (tx) => {
        await tx.subscriber.deleteMany({ where: { id: { in: rows.map((r) => r.id) }, status: 'TRASHED' } });
        await deprovisionVouchers(tx, rows.map((r) => r.username));
        for (const tenantId of new Set(rows.map((r) => r.tenantId))) {
          await this.audit.record({ tenantId, actor: user.id, action: 'subscriber.purge-trash', entity: 'Tenant', entityId: tenantId, meta: { usernames: rows.filter((r) => r.tenantId === tenantId).slice(0, 50).map((r) => r.username) } }, tx);
        }
      });
    }
    const results = [...rows.map((r) => ({ id: r.id, username: r.username, ok: true })), ...this.notFoundIn(input, rows)];
    const succeeded = rows.length;
    return { requested: results.length, succeeded, failed: results.length - succeeded, results };
  }

  /**
   * Sets the end of the paid period by hand, free of charge (a correction, a gift, a migration from another system).
   * Past: the account expires now. Future: it is open until then, including a never-paid one.
   */
  async setExpiry(user: AuthUser, id: string, input: SetExpiry) {
    const sub = await this.find(user, id);
    if (sub.status === 'DISABLED') throw conflict(ErrorCode.SUBSCRIBER_DISABLED, 'This subscriber is disabled; enable it first');
    const open = input.expiresAt > new Date();
    const updated = await this.db.$transaction(async (tx) => {
      const row = await tx.subscriber.update({ where: { id }, data: { expiresAt: input.expiresAt, status: open ? 'ACTIVE' : 'EXPIRED', activatedAt: sub.activatedAt ?? (open ? new Date() : null) } });
      await setExpiration(tx, [sub.username], input.expiresAt);
      if (open) await unblockVouchers(tx, [sub.username]);
      else {
        await blockVouchers(tx, [sub.username]);
        await enqueueDisconnects(tx, [sub.username], 'subscription-expired', user.id);
      }
      await this.audit.record({ tenantId: sub.tenantId, actor: user.id, action: 'subscriber.set-expiry', entity: 'Subscriber', entityId: id, meta: { from: sub.expiresAt?.toISOString() ?? null, to: input.expiresAt.toISOString() } }, tx);
      return row;
    });
    return this.present(updated, this.db);
  }

  // ---- add-on packages ------------------------------------------------------------------------------------------

  /**
   * Buys an add-on: charged like a renewal (wallet, cash or the customer's balance), then the extra data or time is granted for the rest
   * of this period. Only an active subscriber can buy one. A retry with the same Idempotency-Key does not charge or grant twice.
   */
  async buyAddOn(user: AuthUser, id: string, input: BuyAddOn, key: string) {
    const sub = await this.find(user, id);
    if (sub.status !== 'ACTIVE') throw conflict(ErrorCode.SUBSCRIBER_NOT_ACTIVE, 'Only an active subscriber can buy an add-on; renew first');
    const addOn = await this.db.addOn.findFirst({ where: { id: input.addOnId, tenantId: sub.tenantId, isActive: true } });
    if (!addOn) throw new NotFoundException('Add-on not found');
    const idempotencyKey = `subscription:addon:${sub.id}:${key}`;
    const replay = await this.replayAddOn(sub, idempotencyKey, addOn);
    if (replay) return replay;
    try {
      return await this.chargedTransaction(sub.resellerId ? resellerScope(user) : null, async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Subscriber" WHERE id = ${sub.id}::uuid FOR UPDATE`;
        const current = await tx.subscriber.findUniqueOrThrow({ where: { id: sub.id } });
        if (current.status !== 'ACTIVE') throw conflict(ErrorCode.SUBSCRIBER_NOT_ACTIVE, 'Only an active subscriber can buy an add-on; renew first');
        const paid = await this.collect(tx, user, current, {
          unitPrice: addOn.price, quantity: 1, tender: input.tender, fromBalance: input.payWith ? { allowDebt: input.allowDebt } : undefined, idempotencyKey, entryKind: 'ADDON', what: 'add-on',
          meta: { kind: 'ADDON', addOnId: addOn.id, addOnCode: addOn.code, extraMiB: addOn.extraMiB, extraSeconds: addOn.extraSeconds },
        });
        await tx.voucherUsage.createMany({ data: [{ username: sub.username }], skipDuplicates: true });
        const bytes = addOn.extraMiB === null ? null : BigInt(addOn.extraMiB) * 1048576n;
        await tx.$executeRaw`UPDATE voucher_usage SET closed_octets = closed_octets - coalesce(${bytes}::bigint, 0), closed_seconds = closed_seconds - coalesce(${addOn.extraSeconds}::int, 0) WHERE username = ${sub.username}`;
        await this.audit.record({ tenantId: sub.tenantId, actor: user.id, action: 'subscriber.addon', entity: 'Subscriber', entityId: sub.id, meta: { addOnId: addOn.id, code: addOn.code, total: (paid.resellerId ? paid.total : paid.retailTotal).toFixed(2) } }, tx);
        const charge: Charge = { transactionId: paid.row.id, total: paid.total.toFixed(2), retailTotal: paid.retailTotal.toFixed(2), tender: paid.tender, balance: fmt(paid.balance), shiftId: paid.row.shiftId };
        return { addOn: { id: addOn.id, code: addOn.code, name: addOn.name, extraMiB: addOn.extraMiB, extraSeconds: addOn.extraSeconds }, subscriber: await this.present(await tx.subscriber.findUniqueOrThrow({ where: { id: sub.id } }), tx), ...charge };
      });
    } catch (e) {
      if (isUniqueViolation(e)) {
        const replayed = await this.replayAddOn(sub, idempotencyKey, addOn);
        if (replayed) return replayed;
      }
      throw e;
    }
  }

  private async replayAddOn(sub: Subscriber, idempotencyKey: string, addOn: { id: string; code: string; name: string; extraMiB: number | null; extraSeconds: number | null }) {
    const prior = await this.db.transaction.findUnique({ where: { idempotencyKey } });
    if (!prior) return null;
    if (((prior.meta ?? {}) as { addOnId?: string }).addOnId !== addOn.id) throw conflict(ErrorCode.IDEMPOTENCY_KEY_REUSED, 'This Idempotency-Key was already used for a different add-on');
    const current = await this.db.subscriber.findUniqueOrThrow({ where: { id: sub.id } });
    return { addOn: { id: addOn.id, code: addOn.code, name: addOn.name, extraMiB: addOn.extraMiB, extraSeconds: addOn.extraSeconds }, subscriber: await this.present(current, this.db), ...this.chargeOf(prior), replayed: true };
  }

  // ---- refunds ------------------------------------------------------------------------------------------------

  /**
   * Takes back a renewal, an activation or an add-on, the way a voucher sale is taken back: the money returns (to the reseller's wallet
   * and, if the customer paid from their own balance, to that balance as a REFUND entry), and what it bought is undone. A renewal puts
   * back the end date, the plan and the usage it reset, so it must be the latest period change; an add-on takes its extra data or time
   * away again and cannot be refunded once a renewal has replaced the period. One charge can be refunded once. Admin only.
   */
  async refundCharge(user: AuthUser, id: string, transactionId: string) {
    const sub = await this.find(user, id);
    const charge = await this.db.transaction.findFirst({ where: { id: transactionId, subscriberId: sub.id, tenantId: sub.tenantId, type: 'SUBSCRIPTION' } });
    if (!charge) throw new NotFoundException('Charge not found');
    const refundKey = `refund:${charge.id}`;
    try {
      return await this.chargedTransaction(null, async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Subscriber" WHERE id = ${sub.id}::uuid FOR UPDATE`;
        const current = await tx.subscriber.findUniqueOrThrow({ where: { id: sub.id } });
        // Checked first, under the subscriber's lock, so two refunds of one charge cannot both pass.
        if (await tx.transaction.findUnique({ where: { idempotencyKey: refundKey }, select: { id: true } })) throw conflict(ErrorCode.CHARGE_ALREADY_REFUNDED, 'This charge was already refunded');
        const m = (charge.meta ?? {}) as ChargeMeta;
        const isAddOn = m.kind === 'ADDON';
        const retail = new Decimal(m.retailTotal ?? charge.amount.negated().toFixed(2));
        const now = new Date();
        let planChanged = false;
        let nowExpired = false;

        if (isAddOn) {
          const later = await tx.transaction.findMany({ where: { subscriberId: sub.id, type: 'SUBSCRIPTION', createdAt: { gt: charge.createdAt } }, select: { id: true, meta: true } });
          const refunded = new Set((await tx.transaction.findMany({ where: { idempotencyKey: { in: later.map((l) => `refund:${l.id}`) } }, select: { meta: true } })).map((r) => (r.meta as { refundOf?: string }).refundOf));
          if (later.some((l) => (l.meta as ChargeMeta).kind !== 'ADDON' && !refunded.has(l.id))) throw conflict(ErrorCode.REFUND_NOT_LATEST, 'A renewal came after this add-on, which ended the period it was bought for; it cannot be refunded');
          const bytes = m.extraMiB == null ? null : BigInt(m.extraMiB) * 1048576n;
          await tx.$executeRaw`UPDATE voucher_usage SET closed_octets = closed_octets + coalesce(${bytes}::bigint, 0), closed_seconds = closed_seconds + coalesce(${m.extraSeconds ?? null}::int, 0) WHERE username = ${sub.username}`;
        } else {
          if (!m.expiresAt || m.previousExpiresAt === undefined) throw conflict(ErrorCode.CHARGE_NOT_REFUNDABLE, 'This charge has no record of what it changed, so it cannot be undone');
          if (!current.expiresAt || current.expiresAt.getTime() !== new Date(m.expiresAt).getTime()) throw conflict(ErrorCode.REFUND_NOT_LATEST, 'The end date has changed since this charge; only the latest renewal can be refunded');
          const previous = m.previousExpiresAt ? new Date(m.previousExpiresAt) : null;
          const status = current.status === 'DISABLED' ? 'DISABLED' : !previous ? 'PENDING' : previous > now ? 'ACTIVE' : 'EXPIRED';
          const activatedAt = previous ? current.activatedAt : null;
          let planId = current.planId;
          if (m.previousPlanId && m.previousPlanId !== current.planId) {
            const back = await tx.plan.findFirst({ where: { id: m.previousPlanId, tenantId: sub.tenantId } });
            if (back) {
              planId = back.id;
              planChanged = true;
              await setSubscriberGroup(tx, sub.username, back.radiusGroup);
            }
          }
          await tx.subscriber.update({ where: { id: sub.id }, data: { status, expiresAt: previous, activatedAt, planId } });
          if (previous) await setExpiration(tx, [sub.username], previous);
          else await tx.radcheck.deleteMany({ where: { username: sub.username, attribute: ATTR.expiration } });
          if (status === 'EXPIRED' || status === 'PENDING') {
            await blockVouchers(tx, [sub.username]);
            nowExpired = true;
          }
          if (m.usageBefore) {
            await tx.$executeRaw`UPDATE voucher_usage SET closed_octets = closed_octets + ${BigInt(m.usageBefore.bytes)}::bigint, closed_seconds = closed_seconds + ${m.usageBefore.seconds}::int WHERE username = ${sub.username}`;
          }
          if (nowExpired || planChanged) await enqueueDisconnects(tx, [sub.username], 'charge-refunded', user.id);
        }

        // The money: a reseller's wallet gets back what it paid; a customer who paid from their balance gets that back too.
        let walletBalance: Decimal | null = null;
        const walletBack = charge.amount.negated();
        if (charge.resellerId) {
          [{ balance: walletBalance }] = await tx.$queryRaw<{ balance: Decimal }[]>`UPDATE "Reseller" SET balance = balance + ${walletBack} WHERE id = ${charge.resellerId}::uuid RETURNING balance`;
        }
        let customerBalance: Decimal | null = null;
        if (m.payment?.method === 'BALANCE') {
          customerBalance = await this.post(tx, current, retail);
          await tx.subscriberEntry.create({ data: { tenantId: sub.tenantId, subscriberId: sub.id, kind: 'REFUND', amount: retail, balanceAfter: customerBalance, transactionId: charge.id, idempotencyKey: `entry:${refundKey}`, note: isAddOn ? 'add-on refund' : 'renewal refund', createdBy: user.id } });
          if (customerBalance.gte(0)) {
            const after = await tx.subscriber.findUniqueOrThrow({ where: { id: sub.id } });
            if (after.status === 'DISABLED' && after.disabledReason === 'DEBT') await this.liftDebtSuspension(tx, after);
          }
        }
        const row = await tx.transaction.create({
          data: {
            tenantId: sub.tenantId, resellerId: charge.resellerId, type: 'REFUND', status: 'SUCCEEDED', amount: walletBack, balanceAfter: walletBalance, subscriberId: sub.id,
            idempotencyKey: refundKey, createdBy: user.id,
            shiftId: charge.shiftId, // counted against the shift that took the money
            meta: { refundOf: charge.id, by: user.id, retailRefunded: retail.toFixed(2), kind: isAddOn ? 'ADDON' : 'RENEWAL', subscriberUsername: sub.username },
          },
        });
        await this.audit.record({ tenantId: sub.tenantId, actor: user.id, action: 'subscriber.refund', entity: 'Subscriber', entityId: sub.id, meta: { charge: charge.id, refund: row.id, retailRefunded: retail.toFixed(2) } }, tx);
        return {
          refund: { transactionId: row.id, refundOf: charge.id, retailRefunded: retail.toFixed(2), walletRefunded: charge.resellerId ? walletBack.toFixed(2) : null, balanceRefunded: customerBalance ? retail.toFixed(2) : null, balance: fmt(customerBalance), createdAt: row.createdAt },
          subscriber: await this.present(await tx.subscriber.findUniqueOrThrow({ where: { id: sub.id } }), tx),
        };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict(ErrorCode.CHARGE_ALREADY_REFUNDED, 'This charge was already refunded');
      throw e;
    }
  }

  // ---- usage and quota ------------------------------------------------------------------------------------------

  /** Records consumption by hand: added to what is counted, or set to an exact figure. Admin only. */
  async adjustUsage(user: AuthUser, id: string, input: UsageBody, key: string) {
    const sub = await this.find(user, id);
    const bytes = input.usedMiB === undefined ? null : BigInt(input.usedMiB) * 1048576n;
    const seconds = input.usedSeconds ?? null;
    return this.shiftUsage(user, sub, 'usage', key, 'subscriber.usage', { mode: input.mode, usedMiB: input.usedMiB ?? null, usedSeconds: seconds }, async (tx) => {
      if (input.mode === 'set') {
        await tx.$executeRaw`UPDATE voucher_usage SET closed_octets = coalesce(${bytes}::bigint, closed_octets), closed_seconds = coalesce(${seconds}::int, closed_seconds) WHERE username = ${sub.username}`;
      } else {
        await tx.$executeRaw`UPDATE voucher_usage SET closed_octets = closed_octets + coalesce(${bytes}::bigint, 0), closed_seconds = closed_seconds + coalesce(${seconds}::int, 0) WHERE username = ${sub.username}`;
      }
    });
  }

  /** Grants extra data or time for the rest of this period: it lowers what counts as used, so it is gone at the next renewal. Admin only. */
  async grantQuota(user: AuthUser, id: string, input: QuotaBody, key: string) {
    const sub = await this.find(user, id);
    const bytes = input.extraMiB === undefined ? null : BigInt(input.extraMiB) * 1048576n;
    const seconds = input.extraSeconds ?? null;
    return this.shiftUsage(user, sub, 'quota', key, 'subscriber.quota', { extraMiB: input.extraMiB ?? null, extraSeconds: seconds }, async (tx) => {
      await tx.$executeRaw`UPDATE voucher_usage SET closed_octets = closed_octets - coalesce(${bytes}::bigint, 0), closed_seconds = closed_seconds - coalesce(${seconds}::int, 0) WHERE username = ${sub.username}`;
    });
  }

  /** Applies a hand-made change once per Idempotency-Key: a retry returns the subscriber as it is now, marked `replayed`, and changes nothing. */
  private async shiftUsage(user: AuthUser, sub: Subscriber, kind: 'usage' | 'quota', key: string, action: string, meta: Prisma.InputJsonValue, change: (tx: Prisma.TransactionClient) => Promise<void>) {
    if (user.role === 'RESELLER') throw new ForbiddenException('Only an admin changes usage or quota');
    const idempotencyKey = `${kind}:${sub.id}:${key}`;
    const request = meta as Prisma.InputJsonObject;
    const replay = async () => {
      const prior = await this.db.subscriberUsageChange.findUnique({ where: { idempotencyKey } });
      if (!prior) return null;
      if (JSON.stringify(prior.request) !== JSON.stringify(request)) throw conflict(ErrorCode.IDEMPOTENCY_KEY_REUSED, `This Idempotency-Key was already used for a different ${kind} change`);
      return { ...(await this.present(await this.db.subscriber.findUniqueOrThrow({ where: { id: sub.id } }), this.db)), replayed: true };
    };
    const prior = await replay();
    if (prior) return prior;
    try {
      return await this.db.$transaction(async (tx) => {
        // The key is claimed first: a concurrent retry fails on it before changing anything.
        await tx.subscriberUsageChange.create({ data: { tenantId: sub.tenantId, subscriberId: sub.id, action: kind, request, idempotencyKey, createdBy: user.id } });
        await tx.voucherUsage.createMany({ data: [{ username: sub.username }], skipDuplicates: true });
        const before = await tx.voucherUsage.findUniqueOrThrow({ where: { username: sub.username } });
        await change(tx);
        await this.audit.record({ tenantId: sub.tenantId, actor: user.id, action, entity: 'Subscriber', entityId: sub.id, meta: { ...(meta as object), before: { bytes: Number(before.closedOctets), seconds: before.closedSeconds } } }, tx);
        return this.present(sub, tx);
      });
    } catch (e) {
      if (isUniqueViolation(e)) {
        const replayed = await replay();
        if (replayed) return replayed;
      }
      throw e;
    }
  }

  // ---- balance and debt ----------------------------------------------------------------------------------------

  /** The customer paid in: the balance goes up (and clears debt first). */
  addBalance(user: AuthUser, id: string, input: EntryBody, key: string) {
    return this.entry(user, id, 'TOPUP', input, key);
  }

  /** An amount the customer owes is recorded (a renewal on credit, a fee): the balance goes down. Admin only. */
  addDebt(user: AuthUser, id: string, input: EntryBody, key: string) {
    return this.entry(user, id, 'DEBT', input, key);
  }

  private async entry(user: AuthUser, id: string, kind: Extract<SubscriberEntryKind, 'TOPUP' | 'DEBT'>, input: EntryBody, key: string) {
    if (kind === 'DEBT' && user.role === 'RESELLER') throw new ForbiddenException('Only an admin records a debt');
    const sub = await this.find(user, id);
    const amount = new Decimal(input.amount).mul(kind === 'DEBT' ? -1 : 1);
    const idempotencyKey = `entry:${kind.toLowerCase()}:${sub.id}:${key}`;
    const replay = await this.replayEntry(sub, idempotencyKey, kind, amount);
    if (replay) return replay;
    try {
      return await this.db.$transaction(async (tx) => {
        const balanceAfter = await this.post(tx, sub, amount);
        if (kind === 'TOPUP' && balanceAfter.gte(0) && sub.status === 'DISABLED' && sub.disabledReason === 'DEBT') await this.liftDebtSuspension(tx, sub);
        // Money taken over the counter belongs to the cashier's open shift (held in share mode so closing it waits for this).
        const [openShift] = kind === 'TOPUP' ? await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Shift" WHERE "userId" = ${user.id}::uuid AND "closedAt" IS NULL FOR SHARE` : [];
        const row = await tx.subscriberEntry.create({
          data: { tenantId: sub.tenantId, subscriberId: sub.id, kind, amount, balanceAfter, note: input.note ?? null, idempotencyKey, createdBy: user.id, ...(kind === 'TOPUP' && { method: input.method, shiftId: openShift?.id ?? null }) },
        });
        await this.audit.record({ tenantId: sub.tenantId, actor: user.id, action: kind === 'TOPUP' ? 'subscriber.add-balance' : 'subscriber.add-debt', entity: 'Subscriber', entityId: sub.id, meta: { amount: amount.toFixed(2), balanceAfter: balanceAfter.toFixed(2) } }, tx);
        return { entry: presentEntry(row), subscriber: await this.present(await tx.subscriber.findUniqueOrThrow({ where: { id: sub.id } }), tx) };
      });
    } catch (e) {
      if (isUniqueViolation(e)) {
        const replayed = await this.replayEntry(sub, idempotencyKey, kind, amount);
        if (replayed) return replayed;
      }
      throw e;
    }
  }

  /** The debt that locked this account is paid: open it again as it would be (active until its date, expired after it, pending if never paid). */
  private async liftDebtSuspension(tx: Prisma.TransactionClient, sub: Subscriber) {
    const status = !sub.expiresAt ? 'PENDING' : sub.expiresAt > new Date() ? 'ACTIVE' : 'EXPIRED';
    await tx.subscriber.update({ where: { id: sub.id }, data: { status, disabledReason: null } });
    if (status === 'ACTIVE') await unblockVouchers(tx, [sub.username]);
    await this.audit.record({ tenantId: sub.tenantId, actor: 'system', action: 'subscriber.debt-cleared', entity: 'Subscriber', entityId: sub.id, meta: { status } }, tx);
  }

  private async replayEntry(sub: Subscriber, idempotencyKey: string, kind: SubscriberEntryKind, amount: Decimal) {
    const prior = await this.db.subscriberEntry.findUnique({ where: { idempotencyKey } });
    if (!prior) return null;
    if (prior.kind !== kind || !prior.amount.equals(amount)) throw conflict(ErrorCode.IDEMPOTENCY_KEY_REUSED, 'This Idempotency-Key was already used for a different amount');
    return { entry: presentEntry(prior), subscriber: await this.present(await this.db.subscriber.findUniqueOrThrow({ where: { id: sub.id } }), this.db), replayed: true };
  }

  /**
   * Moves the balance by a signed amount in one atomic statement (so two requests at once cannot lose one), and keeps `debtSince`:
   * set when the balance first drops below zero, cleared when it is back to zero or more. Returns the new balance.
   */
  private async post(tx: Prisma.TransactionClient, sub: Subscriber, amount: Decimal): Promise<Decimal> {
    const [{ balance }] = await tx.$queryRaw<{ balance: Decimal }[]>`
      UPDATE "Subscriber"
      SET balance = balance + ${amount},
          "debtSince" = CASE WHEN balance + ${amount} < 0 THEN COALESCE("debtSince", now()) ELSE NULL END
      WHERE id = ${sub.id}::uuid RETURNING balance`;
    return new Decimal(balance);
  }

  /** The subscriber's own ledger, newest first. */
  async ledger(user: AuthUser, id: string, q: LedgerQuery) {
    const sub = await this.find(user, id);
    const rows = await this.db.subscriberEntry.findMany({
      where: { subscriberId: sub.id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const page = pageOf(rows, q.limit);
    return { balance: sub.balance.toFixed(2), items: page.items.map(presentEntry), nextCursor: page.nextCursor };
  }

  // ---- bulk ----------------------------------------------------------------------------------------------------

  /**
   * One action over many subscribers, each in its own transaction: a failure (insufficient wallet, a disabled account, a
   * subscriber that is not yours) is reported for that one and the rest go ahead. Safe to repeat: a renewal uses
   * the same Idempotency-Key for every subscriber, which is already unique per subscriber, so a retry never charges twice.
   */
  async bulk(user: AuthUser, input: Bulk, key: string | undefined) {
    const adminOnly = !['renew', 'disconnect', 'addBalance', 'setAutoRenew', 'assignGroup'].includes(input.action);
    if (adminOnly && user.role === 'RESELLER') throw new ForbiddenException('Only an admin does this to many subscribers');
    const needs: Partial<Record<Bulk['action'], Permission>> = { disable: 'subscribers.suspend', enable: 'subscribers.suspend', delete: 'subscribers.delete', changePlan: 'subscribers.adjust', assignReseller: 'subscribers.adjust', setExpiry: 'subscribers.adjust', addDebt: 'subscribers.adjust' };
    const need = needs[input.action];
    if (need && !mayDo(user, need)) throw new ForbiddenException('Your role does not allow this');
    const idempotencyKey = ['renew', 'addBalance', 'addDebt'].includes(input.action) ? requireKey(key) : '';
    let ids = input.ids;
    if (!ids) {
      const where = await this.filtersFor(user, { ...input.filter!, tenantId: input.tenantId });
      const found = await this.db.subscriber.findMany({ where, select: { id: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: BULK_MAX + 1 });
      if (found.length > BULK_MAX) throw new BadRequestException(`The filter selects more than ${BULK_MAX} subscribers; narrow it`);
      ids = found.map((f) => f.id);
    }
    ids = [...new Set(ids)];
    const known = new Map((await this.db.subscriber.findMany({ where: { id: { in: ids }, ...this.visible(user, input.tenantId) }, select: { id: true, username: true } })).map((r) => [r.id, r.username]));

    const one = async (id: string): Promise<unknown> => {
      switch (input.action) {
        case 'renew': return this.renew(user, id, { periods: input.periods ?? 1, planId: input.planId, payWith: input.payWith, allowDebt: input.allowDebt ?? false }, idempotencyKey);
        case 'addBalance': return this.addBalance(user, id, { amount: input.amount!, note: input.note, method: input.method ?? 'CASH' }, idempotencyKey);
        case 'addDebt': return this.addDebt(user, id, { amount: input.amount!, note: input.note, method: 'CASH' }, idempotencyKey);
        case 'assignGroup': return this.update(user, id, { groupId: input.groupId ?? null });
        case 'setAutoRenew': return this.update(user, id, { autoRenew: input.enabled! });
        case 'disconnect': return this.disconnect(user, id);
        case 'disable': return this.disable(user, id);
        case 'enable': return this.enable(user, id);
        case 'changePlan': return this.update(user, id, { planId: input.planId });
        case 'assignReseller': return this.update(user, id, { resellerId: input.resellerId ?? null });
        case 'setExpiry': return this.setExpiry(user, id, { expiresAt: input.expiresAt! });
        case 'delete': return this.remove(user, id);
      }
    };
    const results: { id: string; username: string | null; ok: boolean; code?: string; message?: string }[] = [];
    for (const id of ids) {
      if (!known.has(id)) {
        results.push({ id, username: null, ok: false, code: 'NOT_FOUND', message: 'Subscriber not found' });
        continue;
      }
      try {
        await one(id);
        results.push({ id, username: known.get(id)!, ok: true });
      } catch (e) {
        if (!(e instanceof HttpException)) throw e; // a bug or an outage must not hide in a list of "failures"
        const r = e.getResponse() as { code?: string; message?: string | string[] };
        results.push({ id, username: known.get(id)!, ok: false, code: r.code ?? HttpStatus[e.getStatus()] ?? 'ERROR', message: Array.isArray(r.message) ? r.message.join('; ') : (r.message ?? e.message) });
      }
    }
    const succeeded = results.filter((r) => r.ok).length;
    return { action: input.action, requested: ids.length, succeeded, failed: ids.length - succeeded, results };
  }

  // ---- helpers -----------------------------------------------------------------------------------------------

  private async groupOf(tenantId: string, groupId: string) {
    if (!(await this.db.subscriberGroup.findFirst({ where: { id: groupId, tenantId }, select: { id: true } }))) throw new NotFoundException('Group not found');
  }

  async find(user: AuthUser, id: string): Promise<Subscriber> {
    const sub = await this.db.subscriber.findFirst({ where: { id, ...this.visible(user) } });
    if (!sub) throw new NotFoundException('Subscriber not found');
    return sub;
  }

  /** The full presentation of one subscriber, for the customer app to pick from. */
  presentOne(s: Subscriber) {
    return this.present(s, this.db);
  }

  private present(s: Subscriber, db: Pick<Prisma.TransactionClient, '$queryRaw' | 'plan' | 'reseller' | 'subscriberGroup'>) {
    return this.namesFor([s], db).then((n) => presentSubscriber(s, n));
  }

  private async namesFor(rows: Subscriber[], db: Pick<Prisma.TransactionClient, '$queryRaw' | 'plan' | 'reseller' | 'subscriberGroup'>): Promise<Names> {
    const planIds = [...new Set(rows.map((r) => r.planId))];
    const resellerIds = [...new Set(rows.flatMap((r) => (r.resellerId ? [r.resellerId] : [])))];
    const groupIds = [...new Set(rows.flatMap((r) => (r.groupId ? [r.groupId] : [])))];
    const [plans, resellers, groups, live] = await Promise.all([
      db.plan.findMany({ where: { id: { in: planIds } }, select: { id: true, code: true, name: true, dataMiB: true, uptimeSeconds: true } }),
      db.reseller.findMany({ where: { id: { in: resellerIds } }, select: { id: true, name: true } }),
      db.subscriberGroup.findMany({ where: { id: { in: groupIds } }, select: { id: true, name: true } }),
      this.liveFor(rows.map((r) => r.username), db),
    ]);
    return { plans: new Map(plans.map((p) => [p.id, p])), resellers: new Map(resellers.map((r) => [r.id, r.name])), groups: new Map(groups.map((g) => [g.id, g.name])), live: new Map(live.map((l) => [l.username, l])) };
  }

  private liveFor(usernames: string[], db: Pick<Prisma.TransactionClient, '$queryRaw'>) {
    if (usernames.length === 0) return Promise.resolve([] as (Live & { username: string })[]);
    return db.$queryRaw<(Live & { username: string })[]>(Prisma.sql`
      SELECT n.username, coalesce(u.closed_seconds, 0)::int AS seconds, coalesce(u.closed_octets, 0)::text AS octets, u.last_session_at AS "lastSessionAt",
             EXISTS (SELECT 1 FROM radacct a WHERE a.username = n.username AND a.acctstoptime IS NULL
                     AND coalesce(a.acctupdatetime, a.acctstarttime) > now() - ${Prisma.raw(ONLINE_WINDOW)}) AS online
      FROM unnest(${usernames}::text[]) AS n(username)
      LEFT JOIN voucher_usage u ON u.username = n.username`);
  }

  /** Usernames (among the subscribers a filter selects) with a session open and recently updated. */
  private async onlineUsernames(where: Prisma.SubscriberWhereInput): Promise<string[]> {
    const tenant = typeof where.tenantId === 'string' ? where.tenantId : null;
    const reseller = typeof where.resellerId === 'string' ? where.resellerId : null;
    const rows = await this.db.$queryRaw<{ username: string }[]>(Prisma.sql`
      SELECT DISTINCT s.username FROM "Subscriber" s
      WHERE (${tenant}::uuid IS NULL OR s."tenantId" = ${tenant}::uuid) AND (${reseller}::uuid IS NULL OR s."resellerId" = ${reseller}::uuid)
        AND EXISTS (SELECT 1 FROM radacct a WHERE a.username = s.username AND a.acctstoptime IS NULL
                    AND coalesce(a.acctupdatetime, a.acctstarttime) > now() - ${Prisma.raw(ONLINE_WINDOW)})`);
    return rows.map((r) => r.username);
  }
}

function requireKey(key: string | undefined): string {
  if (!key) throw new BadRequestException('Idempotency-Key header: required to charge for the first period');
  return key;
}

function normalizeMac(mac: string): string {
  const hex = mac.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  return hex.match(/../g)!.join(':');
}

function tenderFor(tender: Renew['tender'], retailTotal: Decimal): { method: 'CASH'; received: string; change: string } | null {
  if (!tender) return null;
  const received = new Decimal(tender.received);
  if (received.lt(retailTotal)) {
    throw new CodedHttpException(HttpStatus.BAD_REQUEST, ErrorCode.TENDER_TOO_LOW, 'The cash received is less than the price', { retailTotal: retailTotal.toFixed(2), received: received.toFixed(2) });
  }
  return { method: tender.method, received: received.toFixed(2), change: received.minus(retailTotal).toFixed(2) };
}
