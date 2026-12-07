import { Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService, Prisma, type TxType } from '@app/database';
import { z } from 'zod';
import { pageOf, pageSchema } from '../../common/pagination.js';
import { resellerScope, tenantScope } from '../../common/tenancy/tenant-scope.js';
import type { AuthUser } from '../auth/auth-user.js';
import { rangeSchema, resolveRange } from './reports.service.js';

const D = Prisma.Decimal;
const money = (v: Prisma.Decimal | string | null | undefined) => new D(v ?? 0).toFixed(2);

export const distributorsQuerySchema = rangeSchema.extend({ resellerId: z.uuid().optional() });
export type DistributorsQuery = z.infer<typeof distributorsQuerySchema>;
export const distributorLogSchema = rangeSchema.omit({ tenantId: true }).extend(pageSchema.shape).extend({
  type: z.enum(['VOUCHER_SALE', 'SUBSCRIPTION', 'REFUND', 'TOPUP', 'ADJUSTMENT']).optional(),
});
export type DistributorLog = z.infer<typeof distributorLogSchema>;

/** The start of a Khartoum calendar day (UTC+2, no daylight saving), as the instant it begins. */
const dayStart = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 2 * 3_600_000);

interface Row {
  resellerId: string;
  sales: number;
  retail: Prisma.Decimal;
  cost: Prisma.Decimal;
  refunds: number;
  refundedCost: Prisma.Decimal;
  refundedRetail: Prisma.Decimal;
  topUps: Prisma.Decimal;
  adjustments: Prisma.Decimal;
}

/**
 * What each distributor (reseller) moved in a period. A sale has two prices: the retail price (what the customer pays) and what the
 * distributor's wallet was charged after their discount; the difference is the distributor's margin. Refunds give both back.
 */
@Injectable()
export class DistributorsService {
  constructor(private readonly db: DatabaseService) {}

  async summary(user: AuthUser, q: DistributorsQuery) {
    const tenantId = tenantScope(user, q.tenantId);
    const { from, to } = resolveRange(q);
    const own = resellerScope(user);
    const only = own ?? q.resellerId ?? null;
    const rows = await this.db.$queryRaw<Row[]>`
      SELECT t."resellerId",
        count(*) FILTER (WHERE t.type IN ('VOUCHER_SALE', 'SUBSCRIPTION'))::int AS sales,
        coalesce(sum(coalesce((t.meta->>'retailTotal')::numeric, -t.amount)) FILTER (WHERE t.type IN ('VOUCHER_SALE', 'SUBSCRIPTION')), 0) AS retail,
        coalesce(sum(-t.amount) FILTER (WHERE t.type IN ('VOUCHER_SALE', 'SUBSCRIPTION')), 0) AS cost,
        count(*) FILTER (WHERE t.type = 'REFUND')::int AS refunds,
        coalesce(sum(t.amount) FILTER (WHERE t.type = 'REFUND'), 0) AS "refundedCost",
        coalesce(sum(coalesce((t.meta->>'retailRefunded')::numeric, t.amount)) FILTER (WHERE t.type = 'REFUND'), 0) AS "refundedRetail",
        coalesce(sum(t.amount) FILTER (WHERE t.type = 'TOPUP'), 0) AS "topUps",
        coalesce(sum(t.amount) FILTER (WHERE t.type = 'ADJUSTMENT'), 0) AS adjustments
      FROM "Transaction" t
      WHERE t."tenantId" = ${tenantId}::uuid AND t.status = 'SUCCEEDED' AND t."resellerId" IS NOT NULL
        AND (${only}::uuid IS NULL OR t."resellerId" = ${only}::uuid)
        AND t."createdAt" >= ${dayStart(from)} AND t."createdAt" < ${dayStart(nextDay(to))}
      GROUP BY t."resellerId"`;
    const byId = new Map(rows.map((r) => [r.resellerId, r]));
    const resellers = await this.db.reseller.findMany({ where: { tenantId, ...(only ? { id: only } : {}) }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
    const zero = new D(0);
    const items = resellers.map((r) => {
      const x = byId.get(r.id);
      const retail = new D(x?.retail ?? 0).minus(x?.refundedRetail ?? 0);
      const cost = new D(x?.cost ?? 0).minus(x?.refundedCost ?? 0);
      return {
        resellerId: r.id, name: r.name, isActive: r.isActive, discountPct: r.discountPct.toFixed(2),
        sales: x?.sales ?? 0, retailTotal: money(x?.retail), walletCost: money(x?.cost),
        refunds: x?.refunds ?? 0, refundedRetail: money(x?.refundedRetail), refundedCost: money(x?.refundedCost),
        /** After refunds: what the distributor's customers paid, what the wallet paid out, and the difference the distributor kept. */
        netRetail: money(retail), netCost: money(cost), margin: money(retail.minus(cost)),
        topUps: money(x?.topUps), adjustments: money(x?.adjustments),
        balance: r.balance.toFixed(2), creditLimit: r.creditLimit.toFixed(2),
        _retail: retail, _cost: cost, _top: new D(x?.topUps ?? 0), _count: x?.sales ?? 0,
      };
    });
    const sum = (f: (i: (typeof items)[number]) => Prisma.Decimal) => items.reduce((s, i) => s.plus(f(i)), zero);
    const clean = items.map(({ _retail, _cost, _top, _count, ...i }) => i);
    return {
      from, to,
      items: clean,
      totals: {
        sales: items.reduce((n, i) => n + i.sales, 0),
        netRetail: money(sum((i) => i._retail)), netCost: money(sum((i) => i._cost)), margin: money(sum((i) => i._retail.minus(i._cost))),
        topUps: money(sum((i) => i._top)), balance: money(sum((i) => new D(i.balance))),
      },
    };
  }

  /** One distributor's ledger for a period, newest first: each sale with both prices, each refund, top-up and adjustment, with the balance after it. */
  async log(user: AuthUser, resellerId: string, q: DistributorLog) {
    const own = resellerScope(user);
    if (own && own !== resellerId) throw new NotFoundException('Reseller not found');
    const reseller = await this.db.reseller.findFirst({ where: { id: resellerId, ...(user.role === 'SUPER_ADMIN' ? {} : { tenantId: user.tenantId ?? '' }) } });
    if (!reseller) throw new NotFoundException('Reseller not found');
    const { from, to } = resolveRange({ from: q.from, to: q.to });
    const types: TxType[] = q.type ? [q.type] : ['VOUCHER_SALE', 'SUBSCRIPTION', 'REFUND', 'TOPUP', 'ADJUSTMENT'];
    const rows = await this.db.transaction.findMany({
      where: { resellerId, status: 'SUCCEEDED', type: { in: types }, createdAt: { gte: dayStart(from), lt: dayStart(nextDay(to)) } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const page = pageOf(rows, q.limit);
    return {
      resellerId, name: reseller.name, from, to,
      items: page.items.map((t) => {
        const m = (t.meta ?? {}) as { retailTotal?: string; retailRefunded?: string; planCode?: string; quantity?: number; periods?: number; subscriberUsername?: string; reason?: string; auto?: boolean; refundOf?: string };
        const isSale = t.type === 'VOUCHER_SALE' || t.type === 'SUBSCRIPTION';
        const retail = isSale ? new D(m.retailTotal ?? t.amount.negated()) : t.type === 'REFUND' ? new D(m.retailRefunded ?? t.amount).negated() : null;
        return {
          id: t.id, at: t.createdAt, type: t.type,
          /** The wallet's movement: negative for a sale, positive for a refund or top-up. */
          amount: t.amount.toFixed(2),
          /** What the customers paid for it (negative for a refund); null for money that is not a sale. */
          retail: retail ? retail.toFixed(2) : null,
          /** The distributor's margin on this line: retail less what the wallet paid (reversed on a refund). */
          margin: retail ? retail.plus(t.amount).toFixed(2) : null,
          balanceAfter: t.balanceAfter ? t.balanceAfter.toFixed(2) : null,
          planCode: m.planCode ?? null, quantity: m.quantity ?? m.periods ?? null, subscriber: m.subscriberUsername ?? null,
          batchId: t.batchId, subscriberId: t.subscriberId, refundOf: m.refundOf ?? null, auto: m.auto === true, note: m.reason ?? null, createdBy: t.createdBy,
        };
      }),
      nextCursor: page.nextCursor,
    };
  }
}

const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
