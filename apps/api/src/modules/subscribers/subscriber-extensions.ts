import { Body, Controller, Get, Injectable, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { z } from 'zod';
import { DatabaseService, type Prisma, type SubscriberExtension } from '@app/database';
import { blockVouchers, enqueueDisconnects, setExpiration, unblockVouchers } from '@app/radius';
import { ErrorCode, conflict } from '../../common/api-error.js';
import { pageOf, pageSchema } from '../../common/pagination.js';
import { Staff } from '../../common/staff.decorator.js';
import { tenantWhere } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { SubscribersService } from './subscribers.service.js';

const DAY_MS = 86_400_000;
export const MAX_EXTENSION_DAYS = 30;

export const grantExtensionSchema = z.object({
  /** How many days of access to give on top of the paid period (or from now, when it has already ended). */
  days: z.number().int().min(1).max(MAX_EXTENSION_DAYS),
  reason: z.string().trim().max(300).optional(),
});
export type GrantExtension = z.infer<typeof grantExtensionSchema>;

export const listExtensionsSchema = pageSchema
  .extend({ tenantId: z.uuid().optional(), status: z.enum(['ACTIVE', 'SETTLED', 'ENDED', 'CANCELLED']).optional(), subscriberId: z.uuid().optional() });
export type ListExtensions = z.infer<typeof listExtensionsSchema>;

/** An extension whose time ran out without a renewal reads as ENDED, even before anything has written that down. */
const effectiveStatus = (e: SubscriberExtension, now = new Date()) => (e.status === 'ACTIVE' && e.extendedUntil <= now ? 'ENDED' : e.status);

export const presentExtension = (e: SubscriberExtension, who?: { username: string; fullName: string }) => ({
  id: e.id,
  subscriberId: e.subscriberId,
  ...(who ? { username: who.username, fullName: who.fullName } : {}),
  previousExpiresAt: e.previousExpiresAt,
  extendedUntil: e.extendedUntil,
  reason: e.reason,
  status: effectiveStatus(e),
  grantedBy: e.grantedBy,
  createdAt: e.createdAt,
  closedAt: e.closedAt,
});

@Injectable()
export class SubscriberExtensionsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly subscribers: SubscribersService,
  ) {}

  /**
   * Gives a subscriber more days before they have paid. The login opens until the new end, and when they renew afterwards the new period
   * counts from the real end of the paid one, so the days given are not a gift on top. One open extension at a time.
   */
  async grant(user: AuthUser, id: string, input: GrantExtension) {
    const sub = await this.subscribers.find(user, id);
    if (sub.status === 'DISABLED' || sub.status === 'TRASHED') throw conflict(ErrorCode.SUBSCRIBER_DISABLED, 'This subscriber is disabled or deleted; it cannot be extended');
    const now = new Date();
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Subscriber" WHERE id = ${sub.id}::uuid FOR UPDATE`;
      const current = await tx.subscriber.findUniqueOrThrow({ where: { id: sub.id } });
      // A lapsed extension is closed first so it does not block a new one.
      await tx.subscriberExtension.updateMany({ where: { subscriberId: sub.id, status: 'ACTIVE', extendedUntil: { lte: now } }, data: { status: 'ENDED', closedAt: now } });
      if (await tx.subscriberExtension.findFirst({ where: { subscriberId: sub.id, status: 'ACTIVE' }, select: { id: true } })) {
        throw conflict(ErrorCode.EXTENSION_ALREADY_ACTIVE, 'This subscriber already has an extension; cancel it or wait until the subscriber renews');
      }
      // From the real end of the paid period; a second extension after the first ended starts from now.
      const previous = current.expiresAt;
      const base = previous && previous > now ? previous : now;
      const extendedUntil = new Date(base.getTime() + input.days * DAY_MS);
      const row = await tx.subscriberExtension.create({ data: { tenantId: current.tenantId, subscriberId: current.id, previousExpiresAt: previous, extendedUntil, reason: input.reason || null, grantedBy: user.id } });
      await tx.subscriber.update({ where: { id: current.id }, data: { expiresAt: extendedUntil, status: 'ACTIVE', activatedAt: current.activatedAt ?? now } });
      await setExpiration(tx, [current.username], extendedUntil);
      await unblockVouchers(tx, [current.username]);
      await this.audit.record({ tenantId: current.tenantId, actor: user.id, action: 'subscriber.extension-grant', entity: 'Subscriber', entityId: current.id, meta: { days: input.days, from: previous?.toISOString() ?? null, to: extendedUntil.toISOString(), reason: input.reason ?? null } }, tx);
      return presentExtension(row, { username: current.username, fullName: current.fullName });
    });
  }

  /** Takes an open extension back: the paid period's real end is restored, and a subscriber past it is cut off. */
  async cancel(user: AuthUser, id: string, extensionId: string) {
    const sub = await this.subscribers.find(user, id);
    const now = new Date();
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Subscriber" WHERE id = ${sub.id}::uuid FOR UPDATE`;
      const ext = await tx.subscriberExtension.findFirst({ where: { id: extensionId, subscriberId: sub.id } });
      if (!ext) throw new NotFoundException('Extension not found');
      if (ext.status !== 'ACTIVE') throw conflict(ErrorCode.EXTENSION_NOT_ACTIVE, 'This extension is already over');
      const restored = ext.previousExpiresAt;
      const open = restored !== null && restored > now;
      const row = await tx.subscriberExtension.update({ where: { id: ext.id }, data: { status: 'CANCELLED', closedAt: now } });
      const current = await tx.subscriber.findUniqueOrThrow({ where: { id: sub.id } });
      if (current.status !== 'DISABLED') {
        await tx.subscriber.update({ where: { id: sub.id }, data: { expiresAt: restored, status: open ? 'ACTIVE' : 'EXPIRED' } });
        await setExpiration(tx, [sub.username], restored ?? now);
        if (open) await unblockVouchers(tx, [sub.username]);
        else {
          await blockVouchers(tx, [sub.username]);
          await enqueueDisconnects(tx, [sub.username], 'extension-cancelled', user.id);
        }
      }
      await this.audit.record({ tenantId: sub.tenantId, actor: user.id, action: 'subscriber.extension-cancel', entity: 'Subscriber', entityId: sub.id, meta: { extensionId: ext.id, restoredTo: restored?.toISOString() ?? null } }, tx);
      return presentExtension(row, { username: sub.username, fullName: sub.fullName });
    });
  }

  /** The log of extensions, newest first: one subscriber's, or everyone's in the provider. */
  async list(user: AuthUser, q: ListExtensions) {
    const where: Prisma.SubscriberExtensionWhereInput = { ...tenantWhere(user, q.tenantId) };
    if (q.subscriberId) where.subscriberId = q.subscriberId;
    if (q.status === 'ENDED') where.OR = [{ status: 'ENDED' }, { status: 'ACTIVE', extendedUntil: { lte: new Date() } }];
    else if (q.status === 'ACTIVE') Object.assign(where, { status: 'ACTIVE', extendedUntil: { gt: new Date() } });
    else if (q.status) where.status = q.status;
    const rows = await this.db.subscriberExtension.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: q.limit + 1, ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}) });
    const page = pageOf(rows, q.limit);
    const subs = await this.db.subscriber.findMany({ where: { id: { in: [...new Set(page.items.map((r) => r.subscriberId))] } }, select: { id: true, username: true, fullName: true } });
    const byId = new Map(subs.map((s) => [s.id, s]));
    return { items: page.items.map((e) => presentExtension(e, byId.get(e.subscriberId))), nextCursor: page.nextCursor };
  }
}

const idSchema = z.uuid();

@Controller()
export class SubscriberExtensionsController {
  constructor(private readonly extensions: SubscriberExtensionsService) {}

  @Staff('subscribers.adjust')
  @Post('subscribers/:id/extensions')
  grant(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: grantExtensionSchema }) body: GrantExtension) {
    return this.extensions.grant(user, id, body);
  }

  @Staff('subscribers.adjust')
  @Post('subscribers/:id/extensions/:extensionId/cancel')
  cancel(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Param('extensionId', { schema: idSchema }) extensionId: string) {
    return this.extensions.cancel(user, id, extensionId);
  }

  @Staff('subscribers.adjust')
  @Get('subscriber-extensions')
  list(@CurrentUser() user: AuthUser, @Query({ schema: listExtensionsSchema }) query: ListExtensions) {
    return this.extensions.list(user, query);
  }
}
