import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService, Prisma, type Shift } from '@app/database';
import { CodedHttpException, ErrorCode, conflict } from '../../common/api-error.js';
import { isUniqueViolation } from '../../common/db-errors.js';
import { khartoumDayEnd, khartoumDayStart } from '../../common/khartoum.js';
import { Decimal, fmt } from '../../common/money.js';
import { pageOf } from '../../common/pagination.js';
import { tenantScope } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import type { CloseShift, ListShifts, OpenShift } from './shifts.schemas.js';

interface Totals {
  salesCount: number;
  /** Subscription renewals and add-ons sold. */
  subscriptionCount: number;
  vouchersSold: number;
  retailTotal: Decimal;
  walletCost: Decimal;
  refundCount: number;
  refunds: Decimal;
  /** Cash paid into customers' balances. */
  topUps: Decimal;
  /** Cash taken: for sales (what was handed over less the change given) and for balance top-ups. */
  cashTotal: Decimal;
  /** Retail value refunded for sales that had been paid in cash. */
  cashRefunds: Decimal;
}

const ZERO = (): Totals => ({ salesCount: 0, subscriptionCount: 0, topUps: new Decimal(0), vouchersSold: 0, retailTotal: new Decimal(0), walletCost: new Decimal(0), refundCount: 0, refunds: new Decimal(0), cashTotal: new Decimal(0), cashRefunds: new Decimal(0) });

/**
 * A cashier's till session. Sales made while it is open link to it. Totals come from those sales; the
 * expected cash is the opening float plus cash taken, less cash refunded, and is frozen when the shift closes,
 * so a refund made later shows in the totals but never rewrites a closed till count.
 */
@Injectable()
export class ShiftsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  async open(user: AuthUser, input: OpenShift) {
    const tenantId = this.tenantOf(user);
    try {
      const shift = await this.db.$transaction(async (tx) => {
        const created = await tx.shift.create({ data: { tenantId, userId: user.id, resellerId: user.resellerId, openingFloat: new Decimal(input.openingFloat), notes: input.notes ?? null } });
        await this.audit.record({ tenantId, actor: user.id, action: 'shift.open', entity: 'Shift', entityId: created.id, meta: { openingFloat: input.openingFloat } }, tx);
        return created;
      });
      return (await this.present([shift]))[0];
    } catch (e) {
      if (isUniqueViolation(e)) {
        const open = await this.db.shift.findFirst({ where: { userId: user.id, closedAt: null }, select: { id: true } });
        throw conflict(ErrorCode.SHIFT_ALREADY_OPEN, 'You already have an open shift; close it first', { shiftId: open?.id ?? null });
      }
      throw e;
    }
  }

  async close(user: AuthUser, id: string, input: CloseShift) {
    const shift = await this.findVisible(user, id);
    if (shift.userId !== user.id && user.role === 'RESELLER') throw new ForbiddenException('Not your shift');
    {
      const closed = await this.db.$transaction(async (tx) => {
        // Lock the row so a sale being linked cannot slip in between the totals and the close.
        await tx.$queryRaw`SELECT id FROM "Shift" WHERE id = ${id}::uuid FOR UPDATE`;
        const fresh = await tx.shift.findUniqueOrThrow({ where: { id } });
        if (fresh.closedAt) throw conflict(ErrorCode.SHIFT_CLOSED, 'This shift is already closed');
        const totals = (await this.totals(tx, [id])).get(id) ?? ZERO();
        const expected = fresh.openingFloat.plus(totals.cashTotal).minus(totals.cashRefunds);
        const row = await tx.shift.update({
          where: { id },
          data: { closedAt: new Date(), countedCash: new Decimal(input.countedCash), expectedCash: expected, notes: input.notes ?? fresh.notes },
        });
        await this.audit.record({ tenantId: row.tenantId, actor: user.id, action: 'shift.close', entity: 'Shift', entityId: id, meta: { expectedCash: expected.toFixed(2), countedCash: input.countedCash, variance: new Decimal(input.countedCash).minus(expected).toFixed(2) } }, tx);
        return row;
      });
      return (await this.present([closed]))[0];
    }
  }

  /** The signed-in user's open shift, with live totals. */
  async current(user: AuthUser) {
    const shift = await this.db.shift.findFirst({ where: { userId: user.id, closedAt: null } });
    if (!shift) throw new CodedHttpException(404, ErrorCode.NO_OPEN_SHIFT, 'You have no open shift');
    return (await this.present([shift]))[0];
  }

  async get(user: AuthUser, id: string) {
    return (await this.present([await this.findVisible(user, id)]))[0];
  }

  async list(user: AuthUser, q: ListShifts) {
    const where: Prisma.ShiftWhereInput = {};
    if (user.role === 'SUPER_ADMIN') {
      if (!q.tenantId) throw new BadRequestException('tenantId is required for a super admin');
      where.tenantId = q.tenantId;
    } else {
      where.tenantId = tenantScope(user, q.tenantId);
    }
    if (user.role === 'RESELLER') {
      if (q.userId && q.userId !== user.id) throw new ForbiddenException('You can only see your own shifts');
      where.userId = user.id;
    } else if (q.userId) {
      where.userId = q.userId;
    }
    if (q.status) where.closedAt = q.status === 'OPEN' ? null : { not: null };
    if (q.from || q.to) where.openedAt = { ...(q.from && { gte: khartoumDayStart(q.from) }), ...(q.to && { lt: khartoumDayEnd(q.to) }) };
    const rows = await this.db.shift.findMany({
      where,
      orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const page = pageOf(rows, q.limit);
    return { items: await this.present(page.items), nextCursor: page.nextCursor };
  }

  // ---------------------------------------------------------------------------------------------

  private tenantOf(user: AuthUser): string {
    if (!user.tenantId) throw new BadRequestException('Shifts belong to a tenant: sign in as a tenant user');
    return user.tenantId;
  }

  /** A shift the user may see: their own, or any in their tenant for an admin. 404 otherwise. */
  private async findVisible(user: AuthUser, id: string): Promise<Shift> {
    const shift = await this.db.shift.findFirst({
      where: {
        id,
        ...(user.role === 'SUPER_ADMIN' ? {} : { tenantId: user.tenantId ?? '' }),
        ...(user.role === 'RESELLER' ? { userId: user.id } : {}),
      },
    });
    if (!shift) throw new NotFoundException('Shift not found');
    return shift;
  }

  /** Sales and refunds linked to each shift, summed in one query. Amounts come from the ledger rows' meta. */
  private async totals(db: Pick<DatabaseService, '$queryRaw'>, ids: string[]): Promise<Map<string, Totals>> {
    const out = new Map<string, Totals>();
    if (ids.length === 0) return out;
    const rows = await db.$queryRaw<{ id: string; sales: number; subscriptions: number; vouchers: number; retail: Decimal; wallet_cost: Decimal; refund_count: number; refunds: Decimal; cash: Decimal; cash_refunds: Decimal }[]>(Prisma.sql`
      SELECT t."shiftId" AS id,
        (count(*) FILTER (WHERE t.type = 'VOUCHER_SALE'))::int AS sales,
        (count(*) FILTER (WHERE t.type = 'SUBSCRIPTION'))::int AS subscriptions,
        (coalesce(sum((t.meta->>'quantity')::int) FILTER (WHERE t.type = 'VOUCHER_SALE'), 0))::int AS vouchers,
        coalesce(sum((t.meta->>'retailTotal')::numeric) FILTER (WHERE t.type IN ('VOUCHER_SALE', 'SUBSCRIPTION')), 0) AS retail,
        coalesce(sum((t.meta->>'walletCost')::numeric) FILTER (WHERE t.type IN ('VOUCHER_SALE', 'SUBSCRIPTION')), 0) AS wallet_cost,
        (count(*) FILTER (WHERE t.type = 'REFUND'))::int AS refund_count,
        coalesce(sum((t.meta->>'retailRefunded')::numeric) FILTER (WHERE t.type = 'REFUND'), 0) AS refunds,
        coalesce(sum((t.meta->'tender'->>'received')::numeric - (t.meta->'tender'->>'change')::numeric)
                 FILTER (WHERE t.type IN ('VOUCHER_SALE', 'SUBSCRIPTION') AND t.meta->'tender'->>'method' = 'CASH'), 0) AS cash,
        coalesce(sum((t.meta->>'retailRefunded')::numeric) FILTER (WHERE t.type = 'REFUND' AND EXISTS (
          SELECT 1 FROM "Transaction" s WHERE s.id = (t.meta->>'refundOf')::uuid AND s.meta->'tender'->>'method' = 'CASH')), 0) AS cash_refunds
      FROM "Transaction" t
      WHERE t."shiftId" IN (${Prisma.join(ids.map((i) => Prisma.sql`${i}::uuid`))}) AND t.status = 'SUCCEEDED'
      GROUP BY t."shiftId"`);
    const topUps = await db.$queryRaw<{ id: string; cash: Decimal }[]>(Prisma.sql`
      SELECT e."shiftId" AS id, sum(e.amount) AS cash
      FROM "SubscriberEntry" e
      WHERE e."shiftId" IN (${Prisma.join(ids.map((i) => Prisma.sql`${i}::uuid`))}) AND e.kind = 'TOPUP' AND e.method = 'CASH'
      GROUP BY e."shiftId"`);
    const topUpOf = new Map(topUps.map((r) => [r.id, new Decimal(r.cash)]));
    for (const r of rows) {
      const topUp = topUpOf.get(r.id) ?? new Decimal(0);
      out.set(r.id, {
        salesCount: r.sales,
        subscriptionCount: r.subscriptions,
        topUps: topUp,
        vouchersSold: r.vouchers,
        retailTotal: new Decimal(r.retail),
        walletCost: new Decimal(r.wallet_cost),
        refundCount: r.refund_count,
        refunds: new Decimal(r.refunds),
        cashTotal: new Decimal(r.cash).plus(topUp),
        cashRefunds: new Decimal(r.cash_refunds),
      });
      topUpOf.delete(r.id);
    }
    // A shift that only took top-ups has no ledger rows at all.
    for (const [id, topUp] of topUpOf) out.set(id, { ...ZERO(), topUps: topUp, cashTotal: topUp });
    return out;
  }

  private async present(shifts: Shift[]) {
    const totals = await this.totals(this.db, shifts.map((s) => s.id));
    const users = await this.db.user.findMany({ where: { id: { in: [...new Set(shifts.map((s) => s.userId))] } }, select: { id: true, email: true } });
    const resellers = await this.db.reseller.findMany({ where: { id: { in: shifts.flatMap((s) => (s.resellerId ? [s.resellerId] : [])) } }, select: { id: true, name: true } });
    const emailOf = new Map(users.map((u) => [u.id, u.email]));
    const nameOf = new Map(resellers.map((r) => [r.id, r.name]));
    return shifts.map((s) => {
      const t = totals.get(s.id) ?? ZERO();
      const closed = s.closedAt !== null;
      // Open: computed now. Closed: the figure frozen at the close.
      const expected = closed ? (s.expectedCash ?? new Decimal(0)) : s.openingFloat.plus(t.cashTotal).minus(t.cashRefunds);
      return {
        id: s.id,
        status: closed ? ('CLOSED' as const) : ('OPEN' as const),
        cashier: { id: s.userId, email: emailOf.get(s.userId) ?? null, resellerName: s.resellerId ? (nameOf.get(s.resellerId) ?? null) : null },
        openedAt: s.openedAt,
        closedAt: s.closedAt,
        openingFloat: fmt(s.openingFloat),
        totals: {
          salesCount: t.salesCount,
          subscriptionCount: t.subscriptionCount,
          vouchersSold: t.vouchersSold,
          retailTotal: fmt(t.retailTotal),
          walletCost: fmt(t.walletCost),
          refundCount: t.refundCount,
          refunds: fmt(t.refunds),
          topUps: fmt(t.topUps),
          cashTotal: fmt(t.cashTotal),
          cashRefunds: fmt(t.cashRefunds),
        },
        expectedCash: fmt(expected),
        countedCash: fmt(s.countedCash),
        variance: s.countedCash ? fmt(s.countedCash.minus(expected)) : null,
        notes: s.notes,
      };
    });
  }
}
