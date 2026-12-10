import { BadRequestException, Injectable } from '@nestjs/common';
import { DatabaseService, Prisma, khartoumDay } from '@app/database';
import { z } from 'zod';
import { resellerScope, tenantScope } from '../../common/tenancy/tenant-scope.js';
import type { AuthUser } from '../auth/auth-user.js';

const MAX_DAYS = 366;
const DAY = 86_400_000;

export const rangeSchema = z.object({
  tenantId: z.uuid().optional(),
  /** Khartoum calendar days, inclusive. Default: the last 30 days. */
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
});
export type Range = z.infer<typeof rangeSchema>;

export function resolveRange(q: Range, now = new Date()): { from: string; to: string } {
  const to = q.to ?? khartoumDay(now);
  const from = q.from ?? new Date(Date.parse(`${to}T00:00:00Z`) - 29 * DAY).toISOString().slice(0, 10);
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY + 1;
  if (days < 1) throw new BadRequestException('from must not be after to');
  if (days > MAX_DAYS) throw new BadRequestException(`Ask for at most ${MAX_DAYS} days at a time`);
  return { from, to };
}

@Injectable()
export class ReportsService {
  constructor(private readonly db: DatabaseService) {}

  /** What an administrator sees first: how many vouchers are in each state, who is online, today's takings. */
  async summary(user: AuthUser, tenantIdParam?: string) {
    const tenantId = tenantScope(user, tenantIdParam);
    const today = khartoumDay(new Date());
    const [vouchers, online, receipts, sales] = await Promise.all([
      this.db.voucher.groupBy({ by: ['status'], where: { tenantId, deletedAt: null }, _count: { _all: true } }),
      this.db.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM radacct a JOIN nas n ON n.nasname = host(a.nasipaddress)
        WHERE a.acctstoptime IS NULL AND n."tenantId" = ${tenantId}::uuid`,
      this.db.paymentReceipt.count({ where: { tenantId, decision: 'PENDING' } }),
      this.revenueByDay(tenantId, null, today, today),
    ]);
    return {
      vouchersByStatus: Object.fromEntries(vouchers.map((v) => [v.status, v._count._all])),
      sessionsOnline: online[0].n,
      receiptsAwaitingReview: receipts,
      today: sales.at(0) ?? { day: today, count: 0, revenue: '0.00' },
    };
  }

  /**
   * Takings per Khartoum day: voucher sales, online sales and subscription renewals and add-ons, less refunds. A reseller sees what
   * they spent. Top-ups and adjustments move a wallet but are not sales.
   */
  async sales(user: AuthUser, q: Range) {
    const tenantId = tenantScope(user, q.tenantId);
    const { from, to } = resolveRange(q);
    const days = await this.revenueByDay(tenantId, resellerScope(user), from, to);
    const total = days.reduce((s, d) => s + Number(d.revenue) * 100, 0) / 100;
    return { from, to, days, total: total.toFixed(2), count: days.reduce((n, d) => n + d.count, 0) };
  }

  // Transaction.createdAt is a timestamp WITHOUT a time zone, holding UTC. It must be marked as UTC first:
  // applying a zone to it directly would read the UTC clock time as Khartoum time and put sales made between
  // Khartoum midnight and 02:00 on the previous day.
  async revenueByDay(tenantId: string, resellerId: string | null, from: string, to: string) {
    const rows = await this.db.$queryRaw<{ day: string; count: number; revenue: Prisma.Decimal }[]>`
      SELECT (((t."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Khartoum')::date)::text AS day,
             count(*) FILTER (WHERE t.type <> 'REFUND')::int AS count,
             sum(CASE t.type WHEN 'ONLINE_SALE' THEN t.amount ELSE -t.amount END) AS revenue
      FROM "Transaction" t
      WHERE t."tenantId" = ${tenantId}::uuid
        AND t.status = 'SUCCEEDED'
        AND t.type IN ('VOUCHER_SALE', 'ONLINE_SALE', 'SUBSCRIPTION', 'REFUND')
        AND (${resellerId}::uuid IS NULL OR t."resellerId" = ${resellerId}::uuid)
        AND ((t."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Khartoum')::date BETWEEN ${from}::date AND ${to}::date
      GROUP BY 1 ORDER BY 1`;
    return rows.map((r) => ({ day: r.day, count: r.count, revenue: new Prisma.Decimal(r.revenue).toFixed(2) }));
  }

  /** Sessions, online time and traffic per Khartoum day, from the daily rollup. */
  async usage(user: AuthUser, q: Range) {
    const tenantId = tenantScope(user, q.tenantId);
    const { from, to } = resolveRange(q);
    const resellerId = resellerScope(user);
    const rows = await this.db.$queryRaw<{ day: string; sessions: number; seconds: string; input: string; output: string }[]>`
      SELECT u.day::text AS day, sum(u.sessions)::int AS sessions, sum(u.session_seconds)::text AS seconds,
             sum(u.input_octets)::text AS input, sum(u.output_octets)::text AS output
      FROM usage_daily u
      JOIN "Voucher" v ON v.username = u.username
      WHERE v."tenantId" = ${tenantId}::uuid
        AND (${resellerId}::uuid IS NULL OR v."resellerId" = ${resellerId}::uuid)
        AND u.day BETWEEN ${from}::date AND ${to}::date
      GROUP BY u.day ORDER BY u.day`;
    return {
      from,
      to,
      days: rows.map((r) => ({ day: r.day, sessions: r.sessions, seconds: Number(r.seconds), inputOctets: Number(r.input), outputOctets: Number(r.output) })),
    };
  }

  /**
   * The financial report: takings less expenses, per Khartoum day and in total, with the expenses by category. Takings are the same
   * figures as the sales report. A day with neither is left out.
   */
  async financial(user: AuthUser, q: Range) {
    const tenantId = tenantScope(user, q.tenantId);
    const { from, to } = resolveRange(q);
    const [sales, spent, byCategory] = await Promise.all([
      this.revenueByDay(tenantId, null, from, to),
      this.db.expense.groupBy({ by: ['spentOn'], where: { tenantId, spentOn: { gte: new Date(`${from}T00:00:00Z`), lte: new Date(`${to}T00:00:00Z`) } }, _sum: { amount: true } }),
      this.db.expense.groupBy({ by: ['category'], where: { tenantId, spentOn: { gte: new Date(`${from}T00:00:00Z`), lte: new Date(`${to}T00:00:00Z`) } }, _sum: { amount: true }, _count: { _all: true }, orderBy: { _sum: { amount: 'desc' } } }),
    ]);
    const days = new Map<string, { revenue: Prisma.Decimal; expenses: Prisma.Decimal }>();
    const slot = (day: string) => days.get(day) ?? days.set(day, { revenue: new Prisma.Decimal(0), expenses: new Prisma.Decimal(0) }).get(day)!;
    for (const r of sales) slot(r.day).revenue = new Prisma.Decimal(r.revenue);
    for (const e of spent) slot(e.spentOn.toISOString().slice(0, 10)).expenses = e._sum.amount ?? new Prisma.Decimal(0);
    const rows = [...days.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, v]) => ({ day, revenue: v.revenue.toFixed(2), expenses: v.expenses.toFixed(2), net: v.revenue.minus(v.expenses).toFixed(2) }));
    const revenue = rows.reduce((t, r) => t.plus(r.revenue), new Prisma.Decimal(0));
    const expenses = rows.reduce((t, r) => t.plus(r.expenses), new Prisma.Decimal(0));
    return {
      from,
      to,
      days: rows,
      totals: { revenue: revenue.toFixed(2), expenses: expenses.toFixed(2), net: revenue.minus(expenses).toFixed(2) },
      expensesByCategory: byCategory.map((c) => ({ category: c.category, count: c._count._all, total: (c._sum.amount ?? new Prisma.Decimal(0)).toFixed(2) })),
    };
  }
}
