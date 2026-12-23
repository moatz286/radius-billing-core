import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { DatabaseService, Prisma } from '@app/database';
import { dayParam, khartoumDayEnd, khartoumDayStart, khartoumToday } from '../../common/khartoum.js';
import { pageSchema } from '../../common/pagination.js';
import { resellerScope, tenantScope } from '../../common/tenancy/tenant-scope.js';
import type { AuthUser } from '../auth/auth-user.js';

export const listLoginsSchema = z
  .object({
    limit: pageSchema.shape.limit,
    /** The id of the last attempt of the previous page. */
    cursor: z.string().regex(/^\d{1,18}$/).optional(),
    tenantId: z.uuid().optional(),
    /** A voucher code (any case) or a subscriber's username. */
    username: z.string().trim().min(1).max(40).optional(),
    result: z.enum(['accepted', 'rejected']).optional(),
    from: dayParam.optional(),
    to: dayParam.optional(),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { path: ['to'], message: 'to must not be before from' });
export type ListLogins = z.infer<typeof listLoginsSchema>;

export const summaryLoginsSchema = z
  .object({ tenantId: z.uuid().optional(), from: dayParam.optional(), to: dayParam.optional() })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { path: ['to'], message: 'to must not be before from' })
  .refine((v) => !v.from || !v.to || (Date.parse(v.to) - Date.parse(v.from)) / 86_400_000 < 92, { path: ['to'], message: 'Ask for at most 92 days at a time' });
export type SummaryLogins = z.infer<typeof summaryLoginsSchema>;

interface Row {
  id: string;
  username: string;
  reply: string | null;
  device: string | null;
  mac: string | null;
  at: Date;
  kind: 'VOUCHER' | 'SUBSCRIBER' | null;
  status: string | null;
  planCode: string | null;
  deleted: boolean;
  replaced: boolean;
  boundMac: string | null;
}

/**
 * The likeliest cause of a rejected login, from what the account is now (FreeRADIUS logs only that it refused). `check_password` is
 * what is left when nothing is wrong with the account: a mistyped password, or more devices at once than the plan allows.
 */
export type RejectReason = 'unknown_account' | 'replaced' | 'deleted' | 'disabled' | 'expired' | 'depleted' | 'refunded' | 'other_device' | 'check_password';

const hex = (mac: string) => mac.replace(/[^0-9a-f]/gi, '').toUpperCase();

export function rejectReason(r: { kind: string | null; status: string | null; deleted: boolean; replaced: boolean; boundMac: string | null; mac: string | null }): RejectReason {
  if (!r.kind) return 'unknown_account';
  if (r.replaced) return 'replaced';
  if (r.deleted || r.status === 'TRASHED') return 'deleted';
  if (r.status === 'DISABLED') return 'disabled';
  if (r.status === 'EXPIRED') return 'expired';
  if (r.status === 'DEPLETED') return 'depleted';
  if (r.status === 'REFUNDED') return 'refunded';
  if (r.boundMac && r.mac && hex(r.boundMac) !== hex(r.mac)) return 'other_device';
  return 'check_password';
}

@Injectable()
export class LogsService {
  constructor(private readonly db: DatabaseService) {}

  /** The visibility and filter rules both the list and the summary use (everything but paging). */
  private conditionsFor(user: AuthUser, q: Omit<ListLogins, 'limit' | 'cursor'>): Prisma.Sql[] {
    const conditions: Prisma.Sql[] = [];
    if (user.role === 'SUPER_ADMIN' && !q.tenantId) conditions.push(Prisma.sql`(COALESCE(v."tenantId", s."tenantId") IS NULL OR COALESCE(v."tenantId", s."tenantId") = ANY(${user.tenantIds ?? []}::uuid[]))`); // attempts for names that belong to no provider stay visible
    else conditions.push(Prisma.sql`COALESCE(v."tenantId", s."tenantId") = ${tenantScope(user, q.tenantId)}::uuid`);
    const reseller = resellerScope(user);
    if (reseller) conditions.push(Prisma.sql`COALESCE(v."resellerId", s."resellerId") = ${reseller}::uuid`);
    if (q.username) conditions.push(Prisma.sql`p.username IN (${q.username}, ${q.username.toUpperCase()}, ${q.username.toLowerCase()})`);
    if (q.result) conditions.push(q.result === 'accepted' ? Prisma.sql`p.reply = 'Access-Accept'` : Prisma.sql`p.reply IS DISTINCT FROM 'Access-Accept'`);
    if (q.from) conditions.push(Prisma.sql`p.authdate >= ${khartoumDayStart(q.from)}`);
    if (q.to) conditions.push(Prisma.sql`p.authdate < ${khartoumDayEnd(q.to)}`);
    return conditions;
  }

  /**
   * The log at a glance for a period: accepted and rejected per Khartoum day, the accounts and devices with the most rejections. The
   * same visibility as the list. Defaults to the last 7 days.
   */
  async summary(user: AuthUser, q: SummaryLogins) {
    const to = q.to ?? khartoumToday();
    const from = q.from ?? new Date(Date.parse(`${to}T00:00:00Z`) - 6 * 86_400_000).toISOString().slice(0, 10);
    const conditions = this.conditionsFor(user, { tenantId: q.tenantId, from, to });
    const where = Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`;
    const join = Prisma.raw('LEFT JOIN "Voucher" v ON v.username = p.username LEFT JOIN "Subscriber" s ON s.username = p.username');
    const [days, users, devices] = await Promise.all([
      this.db.$queryRaw<{ day: string; accepted: number; rejected: number }[]>(Prisma.sql`
        SELECT (((p.authdate AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Khartoum')::date)::text AS day,
               (count(*) FILTER (WHERE p.reply = 'Access-Accept'))::int AS accepted, (count(*) FILTER (WHERE p.reply IS DISTINCT FROM 'Access-Accept'))::int AS rejected
        FROM radpostauth p ${join} ${where} GROUP BY 1 ORDER BY 1`),
      this.db.$queryRaw<{ username: string; rejected: number }[]>(Prisma.sql`
        SELECT p.username, count(*)::int AS rejected FROM radpostauth p ${join} ${where} AND p.reply IS DISTINCT FROM 'Access-Accept'
        GROUP BY p.username ORDER BY count(*) DESC, p.username LIMIT 10`),
      this.db.$queryRaw<{ device: string | null; accepted: number; rejected: number }[]>(Prisma.sql`
        SELECT p.calledstationid AS device, (count(*) FILTER (WHERE p.reply = 'Access-Accept'))::int AS accepted, (count(*) FILTER (WHERE p.reply IS DISTINCT FROM 'Access-Accept'))::int AS rejected
        FROM radpostauth p ${join} ${where} GROUP BY 1 ORDER BY count(*) DESC LIMIT 10`),
    ]);
    return {
      from,
      to,
      totals: { accepted: days.reduce((n, d) => n + d.accepted, 0), rejected: days.reduce((n, d) => n + d.rejected, 0) },
      days,
      topRejectedAccounts: users,
      devices,
    };
  }

  /**
   * Every login attempt FreeRADIUS answered (its post-auth log), newest first, with what the account is now. The attempted
   * password is never stored or shown. A tenant sees attempts for its own vouchers and subscribers; an attempt for a name
   * that belongs to nobody cannot be tied to a provider, so only a super admin sees those.
   */
  async logins(user: AuthUser, q: ListLogins) {
    const conditions = this.conditionsFor(user, q);
    if (q.cursor) conditions.push(Prisma.sql`p.id < ${q.cursor}::bigint`);
    const where = conditions.length ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}` : Prisma.empty;

    const rows = await this.db.$queryRaw<Row[]>(Prisma.sql`
      SELECT p.id::text AS id, p.username, p.reply, p.calledstationid AS device, p.callingstationid AS mac, p.authdate AS at,
             CASE WHEN v.id IS NOT NULL THEN 'VOUCHER' WHEN s.id IS NOT NULL THEN 'SUBSCRIBER' END AS kind,
             COALESCE(v.status::text, s.status::text) AS status, pl.code AS "planCode",
             (v."deletedAt" IS NOT NULL) AS deleted, (v."replacedById" IS NOT NULL) AS replaced, v."boundMac" AS "boundMac"
      FROM radpostauth p
      LEFT JOIN "Voucher" v ON v.username = p.username
      LEFT JOIN "Subscriber" s ON s.username = p.username
      LEFT JOIN "Plan" pl ON pl.id = COALESCE(v."planId", s."planId")
      ${where}
      ORDER BY p.id DESC
      LIMIT ${q.limit + 1}`);
    const items = rows.slice(0, q.limit).map((r) => ({
      id: r.id,
      username: r.username,
      accepted: r.reply === 'Access-Accept',
      at: r.at,
      mac: r.mac || null,
      device: r.device || null,
      /** Why, when it was rejected. */
      reason: r.reply === 'Access-Accept' ? null : rejectReason(r),
      account: r.kind ? { kind: r.kind, status: r.status, planCode: r.planCode } : null,
    }));
    return { items, nextCursor: rows.length > q.limit ? items[items.length - 1].id : null };
  }
}
