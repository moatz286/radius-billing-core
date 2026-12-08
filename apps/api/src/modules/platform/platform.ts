import { Controller, Get, Injectable, Module } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Redis } from 'ioredis';
import { DatabaseModule, DatabaseService } from '@app/database';
import { loadEnv } from '../../config/env.js';
import { AccessPolicy } from '../../common/access.policy.js';
import type { AuthUser } from '../auth/auth-user.js';
import { NasModule } from '../nas/nas.module.js';
import { NasService } from '../nas/nas.service.js';
import { TenantLimitsModule, TenantLimitsService } from '../tenant-limits/tenant-limits.js';

const DAY = 24 * 60 * 60_000;
type Probe = { status: 'up' | 'down' | 'not-configured'; ms: number | null };

/** Times one call: up with how long it took, or down. */
async function probe(run: () => Promise<unknown>): Promise<Probe> {
  const at = Date.now();
  try {
    await run();
    return { status: 'up', ms: Date.now() - at };
  } catch {
    return { status: 'down', ms: null };
  }
}

/** The platform owner's overview: how the system is doing, and every provider they may act on with what it owes and uses. */
@Injectable()
export class PlatformService {
  constructor(
    private readonly db: DatabaseService,
    private readonly limits: TenantLimitsService,
    private readonly nas: NasService,
  ) {}

  private async redis(): Promise<Probe> {
    const url = loadEnv().REDIS_URL;
    if (!url) return { status: 'not-configured', ms: null };
    const client = new Redis(url, { lazyConnect: true, connectTimeout: 2000, maxRetriesPerRequest: 0, retryStrategy: () => null });
    client.on('error', () => undefined); // a failed probe is the answer, not a crash
    try {
      return await probe(async () => {
        await client.connect();
        await client.ping();
      });
    } finally {
      client.disconnect();
    }
  }

  async overview(user: AuthUser) {
    const ids = user.tenantIds ?? [];
    const now = new Date();
    const since = new Date(now.getTime() - DAY);
    const mine = { tenantId: { in: ids } };
    const [database, redis, tenants, billing, open, commands, oldest, commandsFailed, messagesPending, messagesFailed, receipts, callbacks] = await Promise.all([
      probe(() => this.db.$queryRaw`SELECT 1`),
      this.redis(),
      this.db.tenant.findMany({ where: { id: { in: ids } }, orderBy: { createdAt: 'asc' } }),
      this.db.providerBilling.findMany({ where: mine }),
      this.db.providerInvoice.findMany({ where: { ...mine, status: 'OPEN' }, select: { tenantId: true, amount: true, dueAt: true } }),
      this.db.sessionCommand.count({ where: { ...mine, status: 'PENDING' } }),
      this.db.sessionCommand.findFirst({ where: { ...mine, status: 'PENDING' }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
      this.db.sessionCommand.count({ where: { ...mine, status: 'FAILED', finishedAt: { gte: since } } }),
      this.db.messageLog.count({ where: { ...mine, status: 'PENDING' } }),
      this.db.messageLog.count({ where: { ...mine, status: 'FAILED', createdAt: { gte: since } } }),
      this.db.paymentReceipt.count({ where: { ...mine, decision: 'PENDING' } }),
      this.db.paymentCallback.count({ where: { ...mine, status: 'REJECTED', receivedAt: { gte: since } } }),
    ]);
    const billingOf = new Map(billing.map((b) => [b.tenantId, b]));
    const providers = await Promise.all(
      tenants.map(async (t) => {
        const [limits, usage, devices] = await Promise.all([this.limits.limitsOf(t.id), this.limits.usage(t.id), this.nas.summary(user, { tenantId: t.id })]);
        const invoices = open.filter((i) => i.tenantId === t.id);
        const b = billingOf.get(t.id);
        return {
          id: t.id, name: t.name, slug: t.slug, status: t.status, createdAt: t.createdAt.toISOString(),
          tier: b?.tier ?? null, price: b ? b.price.toString() : null, suspendedForDebt: b?.suspendedForDebt ?? false,
          owing: invoices.reduce((n, i) => n + Number(i.amount), 0).toFixed(2),
          overdue: invoices.some((i) => i.dueAt < now),
          subscribers: { used: usage.subscribers, limit: limits.subscribers },
          servers: { used: usage.servers, limit: limits.servers },
          devices,
        };
      }),
    );
    const sum = (k: 'total' | 'online' | 'degraded' | 'offline' | 'unknown' | 'disabled' | 'openSessions') => providers.reduce((n, p) => n + p.devices[k], 0);
    return {
      generatedAt: now.toISOString(),
      totals: {
        providers: providers.length,
        active: providers.filter((p) => p.status === 'ACTIVE').length,
        suspended: providers.filter((p) => p.status !== 'ACTIVE').length,
        overdue: providers.filter((p) => p.overdue).length,
        owing: providers.reduce((n, p) => n + Number(p.owing), 0).toFixed(2),
        subscribers: providers.reduce((n, p) => n + (p.subscribers.used ?? 0), 0),
      },
      health: {
        database, redis,
        devices: { total: sum('total'), online: sum('online'), degraded: sum('degraded'), offline: sum('offline'), unknown: sum('unknown'), disabled: sum('disabled'), openSessions: sum('openSessions') },
        backlog: {
          commandsPending: commands,
          oldestCommandSeconds: oldest ? Math.max(0, Math.round((now.getTime() - oldest.createdAt.getTime()) / 1000)) : 0,
          commandsFailed24h: commandsFailed,
          messagesPending,
          messagesFailed24h: messagesFailed,
          receiptsPending: receipts,
          callbacksRejected24h: callbacks,
        },
      },
      providers,
    };
  }
}

@Controller('platform')
export class PlatformController {
  constructor(private readonly platform: PlatformService) {}

  @Can(AccessPolicy, 'superAdmin')
  @Get('overview')
  overview(@CurrentUser() user: AuthUser) {
    return this.platform.overview(user);
  }
}

@Module({ imports: [DatabaseModule, NasModule, TenantLimitsModule], controllers: [PlatformController], providers: [PlatformService] })
export class PlatformModule {}
