import { Injectable } from '@nestjs/common';
import { NotFoundException } from '@nestjs/common';
import { DatabaseService, Prisma } from '@app/database';
import { enqueueDisconnectForSession } from '@app/radius';
import { ErrorCode, conflict } from '../../common/api-error.js';
import { pageSchema } from '../../common/pagination.js';
import { resellerScope, tenantScope, tenantWhere } from '../../common/tenancy/tenant-scope.js';
import type { AuthUser } from '../auth/auth-user.js';
import { z } from 'zod';

export const listSessionsSchema = z.object({
  limit: pageSchema.shape.limit,
  /** The id of the last session of the previous page. */
  cursor: z.string().regex(/^\d{1,18}$/).optional(),
  tenantId: z.uuid().optional(),
  /** open: online now. closed: finished sessions. */
  state: z.enum(['open', 'closed']).default('open'),
  /** A voucher code (any case) or a subscriber's username. */
  username: z.string().trim().min(1).max(40).optional(),
});
export type ListSessions = z.infer<typeof listSessionsSchema>;

export const listCommandsSchema = z.object({
  limit: pageSchema.shape.limit,
  tenantId: z.uuid().optional(),
  status: z.enum(['PENDING', 'CLAIMED', 'ACKED', 'GONE', 'REJECTED', 'FAILED']).optional(),
});
export type ListCommands = z.infer<typeof listCommandsSchema>;

interface Row {
  id: string; username: string | null; nas: string; nasName: string | null; startedAt: Date; updatedAt: Date | null;
  stoppedAt: Date | null; seconds: string | null; inputOctets: string | null; outputOctets: string | null;
  ip: string | null; mac: string | null; planCode: string | null; terminateCause: string | null;
}

@Injectable()
export class SessionsService {
  constructor(private readonly db: DatabaseService) {}

  /**
   * Sessions of the caller's tenant, found through the device that carried them. A reseller sees
   * only sessions of their own vouchers. Needs a device whose address matches the session's.
   */
  async list(user: AuthUser, q: ListSessions) {
    const conditions: Prisma.Sql[] = [q.state === 'open' ? Prisma.sql`a.acctstoptime IS NULL` : Prisma.sql`a.acctstoptime IS NOT NULL`];
    if (user.role === 'SUPER_ADMIN' && !q.tenantId) conditions.push(Prisma.sql`n."tenantId" = ANY(${user.tenantIds ?? []}::uuid[])`);
    else conditions.push(Prisma.sql`n."tenantId" = ${tenantScope(user, q.tenantId)}::uuid`);
    const reseller = resellerScope(user);
    if (reseller) conditions.push(Prisma.sql`COALESCE(v."resellerId", s."resellerId") = ${reseller}::uuid`);
    if (q.username) conditions.push(Prisma.sql`a.username IN (${q.username}, ${q.username.toUpperCase()}, ${q.username.toLowerCase()})`);
    if (q.cursor) conditions.push(Prisma.sql`a.radacctid < ${q.cursor}::bigint`);

    const rows = await this.db.$queryRaw<Row[]>(Prisma.sql`
      SELECT a.radacctid::text AS id, a.username, host(a.nasipaddress) AS nas, n.shortname AS "nasName",
             a.acctstarttime AS "startedAt", a.acctupdatetime AS "updatedAt", a.acctstoptime AS "stoppedAt",
             a.acctsessiontime::text AS seconds, a.acctinputoctets::text AS "inputOctets",
             a.acctoutputoctets::text AS "outputOctets", host(a.framedipaddress) AS ip,
             a.callingstationid AS mac, p.code AS "planCode", a.acctterminatecause AS "terminateCause"
      FROM radacct a
      JOIN nas n ON n.nasname = host(a.nasipaddress)
      LEFT JOIN "Voucher" v ON v.username = a.username
      LEFT JOIN "Subscriber" s ON s.username = a.username
      LEFT JOIN "Plan" p ON p.id = COALESCE(v."planId", s."planId")
      WHERE ${Prisma.join(conditions, ' AND ')}
      ORDER BY a.radacctid DESC
      LIMIT ${q.limit + 1}`);
    const items = rows.slice(0, q.limit).map((r) => ({
      id: r.id,
      voucher: r.username,
      planCode: r.planCode,
      device: { address: r.nas, name: r.nasName },
      startedAt: r.startedAt,
      lastUpdateAt: r.updatedAt,
      stoppedAt: r.stoppedAt,
      seconds: r.seconds === null ? null : Number(r.seconds),
      inputOctets: r.inputOctets === null ? null : Number(r.inputOctets),
      outputOctets: r.outputOctets === null ? null : Number(r.outputOctets),
      ip: r.ip,
      mac: r.mac,
      terminateCause: r.terminateCause,
    }));
    return { items, nextCursor: rows.length > q.limit ? items[items.length - 1].id : null };
  }

  /**
   * Asks the device to end an online session. The request is queued and delivered by the net-worker,
   * so this answers at once; the command's status says whether the device did it.
   */
  async disconnect(user: AuthUser, radacctId: string) {
    const tenantIds = user.role === 'SUPER_ADMIN' ? (user.tenantIds ?? []) : [tenantScope(user)];
    const [visible] = await this.db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM radacct a JOIN nas n ON n.nasname = host(a.nasipaddress)
      WHERE a.radacctid = ${radacctId}::bigint AND a.acctstoptime IS NULL
        AND n."tenantId" = ANY(${tenantIds}::uuid[])`;
    if (visible.n === 0) throw new NotFoundException('No such session online');
    const id = await this.db.$transaction((tx) => enqueueDisconnectForSession(tx, { radacctId, reason: 'admin', requestedBy: user.id }));
    if (!id) throw conflict(ErrorCode.SESSION_ALREADY_QUEUED, 'A disconnect for this session is already queued, or its device is not registered');
    return { commandId: id, status: 'PENDING' };
  }

  async commands(user: AuthUser, q: ListCommands) {
    const where: Prisma.SessionCommandWhereInput = {};
    Object.assign(where, tenantWhere(user, q.tenantId));
    if (q.status) where.status = q.status;
    const rows = await this.db.sessionCommand.findMany({ where, orderBy: { createdAt: 'desc' }, take: q.limit });
    return rows.map((c) => ({
      id: c.id, kind: c.kind, status: c.status, voucher: c.username, reason: c.reason, attempts: c.attempts,
      lastError: c.lastError, createdAt: c.createdAt, finishedAt: c.finishedAt,
    }));
  }
}
