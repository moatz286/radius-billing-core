import { BadRequestException, Controller, Get, Header, Inject, Injectable, Module, NotFoundException, Param, Post, Put, Query, Req, StreamableFile, Body } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { z } from 'zod';
import { checkReceiptImage, ReceiptImageError } from '@app/payments';
import type { BlobStore } from '@app/archive';
import { DatabaseModule, DatabaseService, type ProviderInvoice, type ProviderPayment } from '@app/database';
import { AccessPolicy } from '../../common/access.policy.js';
import { conflict, ErrorCode } from '../../common/api-error.js';
import { isUniqueViolation } from '../../common/db-errors.js';
import { Owner } from '../../common/owner.decorator.js';
import { tenantScope, tenantWhere } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { RECEIPT_STORE, receiptStoreProvider } from '../payments/blob-store.provider.js';
import { ProviderBillingModule, ProviderBillingService } from '../provider-billing/provider-billing.js';

const idSchema = z.uuid();
const text = (max: number) => z.string().trim().min(1).max(max);
const accountSchema = z.object({ bankName: text(80), accountName: text(120), accountNumber: text(60), note: z.string().trim().max(300).optional() });
const accountQuery = z.object({ tenantId: z.uuid().optional() });
const submitQuery = z.object({
  tenantId: z.uuid().optional(),
  invoiceId: z.uuid(),
  reference: text(60),
  amount: z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, 'An amount, like 50000 or 50000.00'),
  note: z.string().trim().max(300).optional(),
});
const listQuery = z.object({ tenantId: z.uuid().optional(), status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional() });
const rejectSchema = z.object({ reason: text(300) });

const presentAccount = (a: { bankName: string; accountName: string; accountNumber: string; note: string | null }) => ({ bankName: a.bankName, accountName: a.accountName, accountNumber: a.accountNumber, note: a.note });

@Injectable()
export class ProviderPaymentsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly billing: ProviderBillingService,
    @Inject(RECEIPT_STORE) private readonly store: BlobStore,
  ) {}

  // ---- the account providers pay into

  /** The platform owner's own account, as set by them. */
  async ownAccount(user: AuthUser) {
    const a = await this.db.platformAccount.findUnique({ where: { ownerId: user.id } });
    return a ? presentAccount(a) : null;
  }

  async setOwnAccount(user: AuthUser, input: z.infer<typeof accountSchema>) {
    const data = { bankName: input.bankName, accountName: input.accountName, accountNumber: input.accountNumber, note: input.note ?? null };
    const a = await this.db.platformAccount.upsert({ where: { ownerId: user.id }, create: { ownerId: user.id, ...data }, update: data });
    return presentAccount(a);
  }

  /** Where this provider pays: its owner's account. A provider that signed up alone pays the first account set on the platform. */
  async accountFor(user: AuthUser, tenantId?: string) {
    const id = tenantScope(user, tenantId);
    const tenant = await this.db.tenant.findUnique({ where: { id }, select: { createdById: true } });
    if (!tenant) throw new NotFoundException('Provider not found');
    const a = tenant.createdById
      ? await this.db.platformAccount.findUnique({ where: { ownerId: tenant.createdById } })
      : await this.db.platformAccount.findFirst({ orderBy: { updatedAt: 'asc' } });
    return a ? presentAccount(a) : null;
  }

  // ---- receipts

  /** A provider says it paid an invoice: the receipt picture is the body, the rest is in the query. */
  async submit(user: AuthUser, q: z.infer<typeof submitQuery>, body: unknown) {
    const tenantId = tenantScope(user, q.tenantId);
    const inv = await this.db.providerInvoice.findFirst({ where: { id: q.invoiceId, tenantId } });
    if (!inv) throw new NotFoundException('Invoice not found');
    if (inv.status !== 'OPEN') throw conflict(ErrorCode.PROVIDER_PAYMENT_NOT_PENDING, `This invoice is already ${inv.status.toLowerCase()}`);
    let image;
    try {
      image = checkReceiptImage(Buffer.isBuffer(body) ? body : Buffer.alloc(0));
    } catch (e) {
      if (e instanceof ReceiptImageError) throw new BadRequestException(e.message);
      throw e;
    }
    const storageKey = `provider-payments/${tenantId}/${inv.id}/${image.sha256}.${image.ext}`;
    await this.store.put(storageKey, image.data, image.mime);
    try {
      const p = await this.db.providerPayment.create({
        data: { tenantId, invoiceId: inv.id, amount: q.amount, reference: q.reference, note: q.note ?? null, storageKey, mimeType: image.mime, sizeBytes: image.data.length, sha256: image.sha256, submittedBy: user.id },
      });
      await this.audit.record({ tenantId, actor: user.id, action: 'provider-payment.submit', entity: 'ProviderPayment', entityId: p.id, meta: { invoiceId: inv.id, amount: q.amount } });
      return this.present(p, inv);
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      // Which of the two rules was broken is read from the database, as the driver does not always name the index.
      const waiting = await this.db.providerPayment.count({ where: { invoiceId: inv.id, status: 'PENDING' } });
      if (waiting > 0) throw conflict(ErrorCode.PROVIDER_PAYMENT_PENDING, 'A receipt for this invoice is already waiting for review');
      throw conflict(ErrorCode.PROVIDER_PAYMENT_REFERENCE_USED, 'This reference was already used for a payment');
    }
  }

  private present(p: ProviderPayment, inv: Pick<ProviderInvoice, 'amount' | 'tier' | 'periodStart' | 'periodEnd'> | undefined, tenant?: { name: string; slug: string }) {
    return {
      id: p.id, tenantId: p.tenantId, tenant: tenant ?? null, invoiceId: p.invoiceId,
      invoice: inv ? { amount: inv.amount.toString(), tier: inv.tier, periodStart: inv.periodStart.toISOString(), periodEnd: inv.periodEnd.toISOString() } : null,
      amount: p.amount.toString(), reference: p.reference, note: p.note, status: p.status, rejectReason: p.rejectReason,
      createdAt: p.createdAt.toISOString(), decidedAt: p.decidedAt?.toISOString() ?? null,
      imageUrl: `/billing/payments/${p.id}/image`,
    };
  }

  /** A provider's own submissions; the platform owner's across the providers they may act on. Waiting ones oldest first. */
  async list(user: AuthUser, q: z.infer<typeof listQuery>) {
    const rows = await this.db.providerPayment.findMany({
      where: { ...(q.status ? { status: q.status } : {}), ...tenantWhere(user, q.tenantId) },
      orderBy: { createdAt: q.status === 'PENDING' ? 'asc' : 'desc' },
      take: 100,
    });
    const [invoices, tenants] = await Promise.all([
      this.db.providerInvoice.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.invoiceId))] } } }),
      this.db.tenant.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.tenantId))] } }, select: { id: true, name: true, slug: true } }),
    ]);
    const inv = new Map(invoices.map((i) => [i.id, i]));
    const ten = new Map(tenants.map((t) => [t.id, t]));
    return rows.map((r) => this.present(r, inv.get(r.invoiceId), ten.get(r.tenantId)));
  }

  private async find(user: AuthUser, id: string): Promise<ProviderPayment> {
    const p = await this.db.providerPayment.findFirst({ where: { id, ...tenantWhere(user) } });
    if (!p) throw new NotFoundException('Payment not found');
    return p;
  }

  async image(user: AuthUser, id: string) {
    const p = await this.find(user, id);
    const blob = await this.store.get(p.storageKey);
    if (!blob) throw new NotFoundException('The image is missing from storage');
    return blob;
  }

  /** Accepts the payment: the invoice is marked paid, and a suspension it caused is lifted. */
  async approve(user: AuthUser, id: string) {
    const p = await this.find(user, id);
    const inv = await this.db.providerInvoice.findUnique({ where: { id: p.invoiceId } });
    if (!inv) throw new NotFoundException('Invoice not found');
    await this.db.$transaction(async (tx) => {
      const r = await tx.providerPayment.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'APPROVED', decidedBy: user.id, decidedAt: new Date() } });
      if (r.count === 0) throw conflict(ErrorCode.PROVIDER_PAYMENT_NOT_PENDING, 'This payment was already decided');
      await this.billing.settle(tx, inv, user.id, { method: 'BANK_TRANSFER', reference: p.reference, ...(p.note ? { note: p.note } : {}) });
      await this.audit.record({ tenantId: p.tenantId, actor: user.id, action: 'provider-payment.approve', entity: 'ProviderPayment', entityId: id }, tx);
    });
    return this.present(await this.db.providerPayment.findUniqueOrThrow({ where: { id } }), inv);
  }

  async reject(user: AuthUser, id: string, reason: string) {
    const p = await this.find(user, id);
    const r = await this.db.providerPayment.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'REJECTED', rejectReason: reason, decidedBy: user.id, decidedAt: new Date() } });
    if (r.count === 0) throw conflict(ErrorCode.PROVIDER_PAYMENT_NOT_PENDING, 'This payment was already decided');
    await this.audit.record({ tenantId: p.tenantId, actor: user.id, action: 'provider-payment.reject', entity: 'ProviderPayment', entityId: id, meta: { reason } });
    return this.present(await this.db.providerPayment.findUniqueOrThrow({ where: { id } }), await this.db.providerInvoice.findUnique({ where: { id: p.invoiceId } }) ?? undefined);
  }
}

@Controller()
export class ProviderPaymentsController {
  constructor(private readonly payments: ProviderPaymentsService) {}

  /** What the platform owner has set as where providers pay them. */
  @Owner()
  @Get('platform/account')
  ownAccount(@CurrentUser() user: AuthUser) {
    return this.payments.ownAccount(user);
  }

  @Owner()
  @Put('platform/account')
  setOwnAccount(@CurrentUser() user: AuthUser, @Body({ schema: accountSchema }) body: z.infer<typeof accountSchema>) {
    return this.payments.setOwnAccount(user, body);
  }

  /** The account a provider pays into. */
  @Can(AccessPolicy, 'tenantAdmin')
  @Get('billing/account')
  account(@CurrentUser() user: AuthUser, @Query({ schema: accountQuery }) q: z.infer<typeof accountQuery>) {
    return this.payments.accountFor(user, q.tenantId);
  }

  /** The body is the receipt picture itself (Content-Type image/jpeg, image/png or image/webp). */
  @Can(AccessPolicy, 'tenantAdmin')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('billing/payments')
  submit(@CurrentUser() user: AuthUser, @Query({ schema: submitQuery }) q: z.infer<typeof submitQuery>, @Req() req: Request) {
    return this.payments.submit(user, q, req.body);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Get('billing/payments')
  list(@CurrentUser() user: AuthUser, @Query({ schema: listQuery }) q: z.infer<typeof listQuery>) {
    return this.payments.list(user, q);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Header('Cache-Control', 'private, no-store')
  @Get('billing/payments/:id/image')
  async image(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    const blob = await this.payments.image(user, id);
    return new StreamableFile(blob.data, { type: blob.contentType });
  }

  @Owner()
  @Post('billing/payments/:id/approve')
  approve(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.payments.approve(user, id);
  }

  @Owner()
  @Post('billing/payments/:id/reject')
  reject(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: rejectSchema }) body: z.infer<typeof rejectSchema>) {
    return this.payments.reject(user, id, body.reason);
  }
}

@Module({ imports: [DatabaseModule, ProviderBillingModule], controllers: [ProviderPaymentsController], providers: [ProviderPaymentsService, receiptStoreProvider] })
export class ProviderPaymentsModule {}
