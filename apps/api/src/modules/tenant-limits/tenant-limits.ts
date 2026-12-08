import { Body, Controller, Get, Global, Injectable, Module, NotFoundException, Param, Put, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { DatabaseModule, DatabaseService, type Prisma } from '@app/database';
import { AccessPolicy } from '../../common/access.policy.js';
import { conflict } from '../../common/api-error.js';
import { khartoumDayStart, khartoumToday } from '../../common/khartoum.js';
import { tenantScope } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';

/** What a package allows a provider. A null limit means no limit, which is what a provider has until a super admin sets one. */
export interface TenantLimits {
  subscribers: number | null;
  servers: number | null;
  cardsPerMonth: number | null;
}
export type LimitKind = keyof TenantLimits;

const limit = z.number().int().min(0).max(100_000_000).nullable();
export const setLimitsSchema = z.object({ subscribers: limit, servers: limit, cardsPerMonth: limit });
export type SetLimits = z.infer<typeof setLimitsSchema>;
const tenantQuery = z.object({ tenantId: z.uuid().optional() });

const asLimit = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);
export function readLimits(settings: unknown): TenantLimits {
  const l = ((settings ?? {}) as { limits?: Record<string, unknown> }).limits ?? {};
  return { subscribers: asLimit(l.subscribers), servers: asLimit(l.servers), cardsPerMonth: asLimit(l.cardsPerMonth) };
}

type Db = Pick<DatabaseService, 'tenant' | 'subscriber' | 'nasDevice' | 'voucherBatch'> | Prisma.TransactionClient;

@Injectable()
export class TenantLimitsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  async limitsOf(tenantId: string, db: Db = this.db): Promise<TenantLimits> {
    const tenant = await db.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } });
    return readLimits(tenant?.settings);
  }

  /** How much of each is in use now. Cards count what was generated or sold in batches this Khartoum month. */
  async usage(tenantId: string, db: Db = this.db): Promise<TenantLimits & { [K in LimitKind]: number | null }> {
    const monthStart = khartoumDayStart(`${khartoumToday().slice(0, 7)}-01`);
    const [subscribers, servers, cards] = await Promise.all([
      db.subscriber.count({ where: { tenantId, status: { not: 'TRASHED' } } }),
      db.nasDevice.count({ where: { tenantId } }),
      db.voucherBatch.aggregate({ where: { tenantId, createdAt: { gte: monthStart } }, _sum: { quantity: true } }),
    ]);
    return { subscribers, servers, cardsPerMonth: cards._sum.quantity ?? 0 };
  }

  /**
   * Refuses to go past the package. Existing customers, devices and cards are never touched; only adding more is refused.
   * A check, not a lock: two requests at the same instant can each pass it, by at most one request's worth.
   */
  async assertRoom(tenantId: string, kind: LimitKind, adding: number, db: Db = this.db): Promise<void> {
    const max = (await this.limitsOf(tenantId, db))[kind];
    if (max === null || adding <= 0) return;
    const used = (await this.usage(tenantId, db))[kind] ?? 0;
    if (used + adding > max) {
      throw conflict('LIMIT_REACHED', `Your package allows ${max} ${LABEL[kind]}; ${used} are in use. Upgrade your package to add more.`, { limit: kind, max, used, adding });
    }
  }

  async get(user: AuthUser, tenantId?: string) {
    const id = tenantScope(user, tenantId);
    return { limits: await this.limitsOf(id), usage: await this.usage(id) };
  }

  async set(user: AuthUser, tenantId: string, input: SetLimits) {
    tenantScope(user, tenantId); // a provider this super admin may act on
    const tenant = await this.db.tenant.findUnique({ where: { id: tenantId }, select: { id: true } });
    if (!tenant) throw new NotFoundException('Provider not found');
    await this.write(tenantId, input, user.id);
    return this.get(user, tenantId);
  }

  /** Writes the limits of one provider (atomically, just this key) and records who did it. */
  async write(tenantId: string, input: SetLimits, actor: string) {
    await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE "Tenant" SET settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{limits}', ${JSON.stringify(input)}::jsonb) WHERE id = ${tenantId}::uuid`;
      await this.audit.record({ tenantId, actor, action: 'tenant.limits', entity: 'Tenant', entityId: tenantId, meta: { to: input } }, tx);
    });
  }
}

const LABEL: Record<LimitKind, string> = { subscribers: 'subscribers', servers: 'servers', cardsPerMonth: 'cards a month' };

@Controller()
export class TenantLimitsController {
  constructor(private readonly limits: TenantLimitsService) {}

  /** The signed-in provider's package limits and what is used. */
  @Can(AccessPolicy, 'seller')
  @Get('limits')
  mine(@CurrentUser() user: AuthUser, @Query({ schema: tenantQuery }) q: z.infer<typeof tenantQuery>) {
    return this.limits.get(user, q.tenantId);
  }

  @Can(AccessPolicy, 'superAdmin')
  @Put('tenants/:id/limits')
  set(@CurrentUser() user: AuthUser, @Param('id', { schema: z.uuid() }) id: string, @Body({ schema: setLimitsSchema }) body: SetLimits) {
    return this.limits.set(user, id, body);
  }
}

@Global()
@Module({ imports: [DatabaseModule], controllers: [TenantLimitsController], providers: [TenantLimitsService], exports: [TenantLimitsService] })
export class TenantLimitsModule {}
