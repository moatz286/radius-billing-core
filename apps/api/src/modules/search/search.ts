import { Controller, Get, Injectable, Module, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { DatabaseModule, DatabaseService, type Prisma } from '@app/database';
import { AccessPolicy } from '../../common/access.policy.js';
import { mayDo } from '../../common/permissions.js';
import { resellerScope, tenantWhere } from '../../common/tenancy/tenant-scope.js';
import type { AuthUser } from '../auth/auth-user.js';

export const searchSchema = z.object({
  tenantId: z.uuid().optional(),
  /** A name, a login, a phone number, a card code or the start of one. */
  q: z.string().trim().min(2).max(60),
  /** Matches per kind. */
  limit: z.coerce.number().int().min(1).max(20).default(6),
});
export type Search = z.infer<typeof searchSchema>;

/** One box for everything: subscribers, cards, resellers and support tickets. Each kind shows only what the caller may already see. */
@Injectable()
export class SearchService {
  constructor(private readonly db: DatabaseService) {}

  async search(user: AuthUser, s: Search) {
    const scope = tenantWhere(user, s.tenantId);
    const reseller = resellerScope(user);
    const q = s.q;
    const code = q.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    // A number as typed: with or without 00 / +, a leading 0 or the Sudan country code, so every way of writing it finds the same customer.
    const digits = q.replace(/\D/g, '').replace(/^00/, '').replace(/^249/, '');
    const sub: Prisma.SubscriberWhereInput = {
      ...scope,
      status: { not: 'TRASHED' },
      ...(reseller ? { resellerId: reseller } : {}),
      OR: [{ username: { contains: q.toLowerCase() } }, { fullName: { contains: q, mode: 'insensitive' } }, ...(digits.length >= 4 ? [{ phone: { contains: digits.replace(/^0+/, '') } }] : [])],
    };
    const [subscribers, vouchers, resellers, tickets] = await Promise.all([
      this.db.subscriber.findMany({ where: sub, orderBy: { fullName: 'asc' }, take: s.limit, select: { id: true, username: true, fullName: true, phone: true, status: true } }),
      code.length >= 3
        ? this.db.voucher.findMany({ where: { ...scope, deletedAt: null, username: { startsWith: code }, ...(reseller ? { resellerId: reseller } : {}) }, orderBy: { username: 'asc' }, take: s.limit, select: { username: true, status: true, planId: true } })
        : [],
      reseller ? [] : this.db.reseller.findMany({ where: { ...scope, name: { contains: q, mode: 'insensitive' } }, orderBy: { name: 'asc' }, take: s.limit, select: { id: true, name: true, phone: true } }),
      mayDo(user, 'support.manage') && !reseller ? this.db.supportTicket.findMany({ where: { ...scope, subject: { contains: q, mode: 'insensitive' } }, orderBy: { lastMessageAt: 'desc' }, take: s.limit, select: { id: true, subject: true, status: true } }) : [],
    ]);
    const plans = vouchers.length ? await this.db.plan.findMany({ where: { id: { in: [...new Set(vouchers.map((v) => v.planId))] } }, select: { id: true, name: true } }) : [];
    const planName = new Map(plans.map((p) => [p.id, p.name]));
    return {
      subscribers,
      vouchers: vouchers.map((v) => ({ code: v.username, status: v.status, planName: planName.get(v.planId) ?? null })),
      resellers,
      tickets,
    };
  }
}

@Controller('search')
export class SearchController {
  constructor(private readonly search: SearchService) {}

  @Can(AccessPolicy, 'seller')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get()
  find(@CurrentUser() user: AuthUser, @Query({ schema: searchSchema }) q: Search) {
    return this.search.search(user, q);
  }
}

@Module({ imports: [DatabaseModule], controllers: [SearchController], providers: [SearchService] })
export class SearchModule {}
