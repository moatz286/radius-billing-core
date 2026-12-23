import { Body, ConflictException, Controller, Get, Injectable, Module, NotFoundException, Param, Post, Put, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { DatabaseModule, DatabaseService, type Prisma, type ProviderBilling, type ProviderInvoice } from '@app/database';
import { firstInvoice, liftSuspensionIfSettled } from '@app/radius';
import { AccessPolicy } from '../../common/access.policy.js';
import { tenantScope, tenantWhere } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { PlatformTiersModule, PlatformTiersService, tierLimits } from '../platform-tiers/platform-tiers.js';
import { TenantLimitsService } from '../tenant-limits/tenant-limits.js';

const tenantQuery = z.object({ tenantId: z.uuid().optional() });
const invoicesQuery = z.object({ status: z.enum(['OPEN', 'PAID', 'VOID']).optional(), tenantId: z.uuid().optional() });
const payInvoiceSchema = z.object({
  method: z.string().trim().min(1).max(40).default('BANK_TRANSFER'),
  reference: z.string().trim().max(120).optional(),
  note: z.string().trim().max(500).optional(),
});
const setBillingSchema = z.object({
  tier: z.string().trim().min(1).max(40),
  /** Overrides the package price for this provider (a discount, or a special deal). */
  price: z.number().min(0).max(1_000_000_000).optional(),
  graceDays: z.number().int().min(0).max(60).optional(),
  autoInvoice: z.boolean().optional(),
  /** Also set the subscriber, server and card limits to what the package allows. Default yes. */
  applyLimits: z.boolean().default(true),
});

const presentInvoice = (i: ProviderInvoice) => ({
  id: i.id, tenantId: i.tenantId, tier: i.tier, amount: i.amount.toString(), periodStart: i.periodStart.toISOString(), periodEnd: i.periodEnd.toISOString(),
  dueAt: i.dueAt.toISOString(), status: i.status, paidAt: i.paidAt?.toISOString() ?? null, method: i.method, reference: i.reference, note: i.note,
});
const presentBilling = (b: ProviderBilling) => ({ tier: b.tier, price: b.price.toString(), graceDays: b.graceDays, autoInvoice: b.autoInvoice, suspendedForDebt: b.suspendedForDebt });

@Injectable()
export class ProviderBillingService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly limits: TenantLimitsService,
    private readonly tiers: PlatformTiersService,
  ) {}

  /** A provider's own package, what it owes and its invoices. A super admin names the provider. */
  async mine(user: AuthUser, tenantId?: string) {
    const id = tenantScope(user, tenantId);
    const [billing, invoices, tenant] = await Promise.all([
      this.db.providerBilling.findUnique({ where: { tenantId: id } }),
      this.db.providerInvoice.findMany({ where: { tenantId: id }, orderBy: { periodStart: 'desc' }, take: 24 }),
      this.db.tenant.findUnique({ where: { id }, select: { status: true } }),
    ]);
    const open = invoices.filter((i) => i.status === 'OPEN');
    const owing = open.reduce((n, i) => n + Number(i.amount), 0);
    const next = open.map((i) => i.dueAt).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
    return { billing: billing ? presentBilling(billing) : null, status: tenant?.status ?? null, owing: owing.toFixed(2), nextDueAt: next?.toISOString() ?? null, invoices: invoices.map(presentInvoice) };
  }

  /** The invoices of the providers the platform operator may act on, newest first. */
  async list(user: AuthUser, q: z.infer<typeof invoicesQuery>) {
    const rows = await this.db.providerInvoice.findMany({
      where: { ...(q.status ? { status: q.status } : {}), ...tenantWhere(user, q.tenantId) },
      orderBy: [{ status: 'asc' }, { dueAt: 'asc' }],
      take: 300,
    });
    const tenants = await this.db.tenant.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.tenantId))] } }, select: { id: true, name: true, slug: true, status: true } });
    const by = new Map(tenants.map((t) => [t.id, t]));
    return rows.map((r) => ({ ...presentInvoice(r), tenant: by.get(r.tenantId) ?? null }));
  }

  /** Records a payment received outside the platform (bank transfer, cash). Lifts a suspension it was the cause of. */
  async pay(user: AuthUser, id: string, input: z.infer<typeof payInvoiceSchema>) {
    const inv = await this.db.providerInvoice.findUnique({ where: { id } });
    if (!inv || !user.tenantIds?.includes(inv.tenantId)) throw new NotFoundException('Invoice not found');
    if (inv.status !== 'OPEN') throw new ConflictException(`This invoice is already ${inv.status.toLowerCase()}`);
    const lifted = await this.db.$transaction((tx) => this.settle(tx, inv, user.id, input));
    return { ...presentInvoice((await this.db.providerInvoice.findUniqueOrThrow({ where: { id } }))), suspensionLifted: lifted };
  }

  /** Marks one open invoice paid inside the caller's transaction, and lifts a suspension it was the cause of. */
  async settle(tx: Prisma.TransactionClient, inv: ProviderInvoice, actor: string, input: z.infer<typeof payInvoiceSchema>): Promise<boolean> {
    const r = await tx.providerInvoice.updateMany({ where: { id: inv.id, status: 'OPEN' }, data: { status: 'PAID', paidAt: new Date(), method: input.method, reference: input.reference ?? null, note: input.note ?? null, recordedBy: actor } });
    if (r.count === 0) throw new ConflictException('This invoice was just settled');
    await this.audit.record({ tenantId: inv.tenantId, actor, action: 'provider-invoice.pay', entity: 'ProviderInvoice', entityId: inv.id, meta: { amount: inv.amount.toString(), method: input.method } }, tx);
    return liftSuspensionIfSettled(tx, inv.tenantId);
  }

  async void(user: AuthUser, id: string) {
    const inv = await this.db.providerInvoice.findUnique({ where: { id } });
    if (!inv || !user.tenantIds?.includes(inv.tenantId)) throw new NotFoundException('Invoice not found');
    if (inv.status !== 'OPEN') throw new ConflictException(`This invoice is already ${inv.status.toLowerCase()}`);
    await this.db.$transaction(async (tx) => {
      await tx.providerInvoice.updateMany({ where: { id, status: 'OPEN' }, data: { status: 'VOID', recordedBy: user.id } });
      await this.audit.record({ tenantId: inv.tenantId, actor: user.id, action: 'provider-invoice.void', entity: 'ProviderInvoice', entityId: id }, tx);
      await liftSuspensionIfSettled(tx, inv.tenantId);
    });
    return presentInvoice(await this.db.providerInvoice.findUniqueOrThrow({ where: { id } }));
  }

  /** Puts a provider on a package (or changes it): price, grace, and by default the limits. Starts billing with a first invoice if there is none. */
  async set(user: AuthUser, tenantId: string, input: z.infer<typeof setBillingSchema>) {
    tenantScope(user, tenantId); // a provider this super admin may act on
    if (!(await this.db.tenant.count({ where: { id: tenantId } }))) throw new NotFoundException('Provider not found');
    const tier = await this.tiers.choose(input.tier, false);
    const price = input.price ?? tier.price.toNumber();
    await this.db.$transaction(async (tx) => {
      await tx.providerBilling.upsert({
        where: { tenantId },
        create: { tenantId, tier: input.tier, price, graceDays: input.graceDays ?? 3, autoInvoice: input.autoInvoice ?? true },
        update: { tier: input.tier, price, ...(input.graceDays !== undefined ? { graceDays: input.graceDays } : {}), ...(input.autoInvoice !== undefined ? { autoInvoice: input.autoInvoice } : {}) },
      });
      if (!(await tx.providerInvoice.count({ where: { tenantId } }))) await tx.providerInvoice.create({ data: firstInvoice(tenantId, input.tier, price) });
      await this.audit.record({ tenantId, actor: user.id, action: 'provider-billing.set', entity: 'Tenant', entityId: tenantId, meta: { tier: input.tier, price } }, tx);
    });
    if (input.applyLimits) await this.limits.write(tenantId, tierLimits(tier), user.id);
    return this.mine(user, tenantId);
  }
}

@Controller()
export class ProviderBillingController {
  constructor(private readonly billing: ProviderBillingService) {}

  @Can(AccessPolicy, 'tenantAdmin')
  @Get('billing')
  mine(@CurrentUser() user: AuthUser, @Query({ schema: tenantQuery }) q: z.infer<typeof tenantQuery>) {
    return this.billing.mine(user, q.tenantId);
  }

  @Can(AccessPolicy, 'superAdmin')
  @Put('tenants/:id/billing')
  set(@CurrentUser() user: AuthUser, @Param('id', { schema: z.uuid() }) id: string, @Body({ schema: setBillingSchema }) body: z.infer<typeof setBillingSchema>) {
    return this.billing.set(user, id, body);
  }

  @Can(AccessPolicy, 'superAdmin')
  @Get('provider-invoices')
  list(@CurrentUser() user: AuthUser, @Query({ schema: invoicesQuery }) q: z.infer<typeof invoicesQuery>) {
    return this.billing.list(user, q);
  }

  @Can(AccessPolicy, 'superAdmin')
  @Post('provider-invoices/:id/pay')
  pay(@CurrentUser() user: AuthUser, @Param('id', { schema: z.uuid() }) id: string, @Body({ schema: payInvoiceSchema }) body: z.infer<typeof payInvoiceSchema>) {
    return this.billing.pay(user, id, body);
  }

  @Can(AccessPolicy, 'superAdmin')
  @Post('provider-invoices/:id/void')
  void(@CurrentUser() user: AuthUser, @Param('id', { schema: z.uuid() }) id: string) {
    return this.billing.void(user, id);
  }
}

@Module({ imports: [DatabaseModule, PlatformTiersModule], controllers: [ProviderBillingController], providers: [ProviderBillingService], exports: [ProviderBillingService] })
export class ProviderBillingModule {}
