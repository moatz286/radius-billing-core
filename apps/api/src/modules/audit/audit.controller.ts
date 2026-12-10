import { Controller, Get, Injectable, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { z } from 'zod';
import { DatabaseService, type Prisma } from '@app/database';
import { dayParam, khartoumDayEnd, khartoumDayStart } from '../../common/khartoum.js';
import { pageOf, pageSchema } from '../../common/pagination.js';
import { Staff } from '../../common/staff.decorator.js';
import { tenantWhere } from '../../common/tenancy/tenant-scope.js';
import type { AuthUser } from '../auth/auth-user.js';

export const listAuditSchema = pageSchema
  .extend({
    tenantId: z.uuid().optional(),
    /** The kind of thing changed: Voucher, VoucherBatch, Plan, Subscriber, Expense... */
    entity: z.string().trim().min(1).max(40).optional(),
    entityId: z.string().trim().min(1).max(64).optional(),
    /** Matches the start of the action, so `voucher` finds voucher.delete, voucher.disable... */
    action: z.string().trim().min(1).max(60).optional(),
    actor: z.string().trim().min(1).max(64).optional(),
    from: dayParam.optional(),
    to: dayParam.optional(),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { path: ['to'], message: 'to must not be before from' });
export type ListAudit = z.infer<typeof listAuditSchema>;

@Injectable()
export class AuditQueryService {
  constructor(private readonly db: DatabaseService) {}

  /** Who did what, newest first, for the provider (a super admin: for the providers they may act on). */
  async list(user: AuthUser, q: ListAudit) {
    const where: Prisma.AuditLogWhereInput = { ...tenantWhere(user, q.tenantId) };
    if (q.entity) where.entity = q.entity;
    if (q.entityId) where.entityId = q.entityId;
    if (q.action) where.action = { startsWith: q.action };
    if (q.actor) where.actor = q.actor;
    if (q.from || q.to) where.createdAt = { ...(q.from ? { gte: khartoumDayStart(q.from) } : {}), ...(q.to ? { lt: khartoumDayEnd(q.to) } : {}) };
    const rows = await this.db.auditLog.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: q.limit + 1, ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}) });
    const page = pageOf(rows, q.limit);
    const ids = [...new Set(page.items.map((r) => r.actor).filter((a) => /^[0-9a-f-]{36}$/.test(a)))];
    const users = ids.length ? await this.db.user.findMany({ where: { id: { in: ids } }, select: { id: true, email: true } }) : [];
    const emailOf = new Map(users.map((u) => [u.id, u.email]));
    return {
      items: page.items.map((r) => ({ id: r.id, at: r.createdAt, actor: r.actor, actorEmail: emailOf.get(r.actor) ?? null, action: r.action, entity: r.entity, entityId: r.entityId, meta: r.meta })),
      nextCursor: page.nextCursor,
    };
  }
}

@Controller('audit-logs')
export class AuditController {
  constructor(private readonly audit: AuditQueryService) {}

  @Staff('audit.view')
  @Get()
  list(@CurrentUser() user: AuthUser, @Query({ schema: listAuditSchema }) query: ListAudit) {
    return this.audit.list(user, query);
  }
}
