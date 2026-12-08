import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { DatabaseService, Prisma } from '@app/database';
import { dayParam, khartoumDayEnd, khartoumDayStart } from '../../common/khartoum.js';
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
}

@Injectable()
export class LogsService {
  constructor(private readonly db: DatabaseService) {}

  /**
   * Every login attempt FreeRADIUS answered (its post-auth log), newest first, with what the account is now. The attempted
   * password is never stored or shown. A tenant sees attempts for its own vouchers and subscribers; an attempt for a name
   * that belongs to nobody cannot be tied to a provider, so only a super admin sees those.
   */
  async logins(user: AuthUser, q: ListLogins) {
    const conditions: Prisma.Sql[] = [];
    if (user.role === 'SUPER_ADMIN' && !q.tenantId) conditions.push(Prisma.sql`(COALESCE(v."tenantId", s."tenantId") IS NULL OR COALESCE(v."tenantId", s."tenantId") = ANY(${user.tenantIds ?? []}::uuid[]))`); // attempts for names that belong to no provider stay visible
    else conditions.push(Prisma.sql`COALESCE(v."tenantId", s."tenantId") = ${tenantScope(user, q.tenantId)}::uuid`);
    const reseller = resellerScope(user);
    if (reseller) conditions.push(Prisma.sql`COALESCE(v."resellerId", s."resellerId") = ${reseller}::uuid`);
    if (q.username) conditions.push(Prisma.sql`p.username IN (${q.username}, ${q.username.toUpperCase()}, ${q.username.toLowerCase()})`);
    if (q.result) conditions.push(q.result === 'accepted' ? Prisma.sql`p.reply = 'Access-Accept'` : Prisma.sql`p.reply IS DISTINCT FROM 'Access-Accept'`);
    if (q.from) conditions.push(Prisma.sql`p.authdate >= ${khartoumDayStart(q.from)}`);
    if (q.to) conditions.push(Prisma.sql`p.authdate < ${khartoumDayEnd(q.to)}`);
    if (q.cursor) conditions.push(Prisma.sql`p.id < ${q.cursor}::bigint`);
    const where = conditions.length ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}` : Prisma.empty;

    const rows = await this.db.$queryRaw<Row[]>(Prisma.sql`
      SELECT p.id::text AS id, p.username, p.reply, p.calledstationid AS device, p.callingstationid AS mac, p.authdate AS at,
             CASE WHEN v.id IS NOT NULL THEN 'VOUCHER' WHEN s.id IS NOT NULL THEN 'SUBSCRIBER' END AS kind,
             COALESCE(v.status::text, s.status::text) AS status, pl.code AS "planCode"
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
      mac: r.mac,
      device: r.device,
      account: r.kind ? { kind: r.kind, status: r.status, planCode: r.planCode } : null,
    }));
    return { items, nextCursor: rows.length > q.limit ? items[items.length - 1].id : null };
  }
}
