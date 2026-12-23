import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { SecretBox } from '@app/crypto';
import { notifyTelegram } from '@app/messaging';
import type { BlobStore } from '@app/archive';
import { DatabaseService, Prisma } from '@app/database';
import {
  PaymentError,
  PaymentService,
  PrismaPaymentUnitOfWork,
  ReceiptImageError,
  checkReceiptImage,
  createPrismaSettleEffect,
  hashLine,
  readReceipt,
  readStatement,
  type OcrEngine,
  type ParsedReceipt,
  type StatementLineRecord,
} from '@app/payments';
import { createVoucherBatch, generateCode } from '@app/radius';
import { CodedHttpException, ErrorCode, conflict } from '../../common/api-error.js';
import { isUniqueViolation } from '../../common/db-errors.js';
import { khartoumDayEnd, khartoumDayStart } from '../../common/khartoum.js';
import { Decimal, fmt } from '../../common/money.js';
import { pageOf } from '../../common/pagination.js';
import { resellerScope, tenantScope, tenantWhere } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { presentPlan } from '../plans/plans.service.js';
import { RECEIPT_STORE } from './blob-store.provider.js';
import { OCR_ENGINE } from './ocr.provider.js';
import type { ListReceipts, PaymentSettings, PortalPurchase, StatementLines } from './payments.schemas.js';

const DEFAULT_TTL_MINUTES = 60;
const MAX_RECEIPTS_PER_REFERENCE = 5;

/** What OCR would have read. Until an OCR engine is plugged in every field is unknown, so
 *  every automatic check is "unverified" and a person decides. */
const UNREAD: ParsedReceipt = {
  trxId: null, amountMinor: null, localDate: null, localTime: null, occurredAt: null,
  fromAccount: null, toAccount: null, status: null, issues: [],
};

export interface TenantPaymentConfig {
  toAccount: string;
  accountTitle: string;
  autoSettleExactMatches: boolean;
  referenceTtlMinutes: number;
}

export function readPaymentConfig(settings: unknown): TenantPaymentConfig {
  const s = (settings ?? {}) as Record<string, unknown>;
  return {
    toAccount: typeof s.toAccount === 'string' ? s.toAccount : '',
    accountTitle: typeof s.accountTitle === 'string' ? s.accountTitle : '',
    autoSettleExactMatches: s.autoSettleExactMatches === true,
    referenceTtlMinutes: typeof s.referenceTtlMinutes === 'number' ? s.referenceTtlMinutes : DEFAULT_TTL_MINUTES,
  };
}

@Injectable()
export class PaymentsApiService {
  /** Matching and settling, with the effects that deliver what was paid for. */
  readonly payments: PaymentService;
  private readonly logger = new Logger(PaymentsApiService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    @Inject(RECEIPT_STORE) private readonly store: BlobStore,
    @Inject(OCR_ENGINE) private readonly ocr: OcrEngine | null,
  ) {
    this.payments = new PaymentService(
      new PrismaPaymentUnitOfWork(db),
      createPrismaSettleEffect({ onOnlineSale: (tx, ref) => this.deliverOnlineSale(tx, ref.transactionId) }),
    );
  }

  // ---------------------------------------------------------------- references

  /** What the captive portal shows before a purchase: the provider, what it sells and where to pay. Public. */
  async portalInfo(slug: string) {
    const tenant = await this.db.tenant.findFirst({ where: { slug, status: 'ACTIVE' } });
    if (!tenant) throw new NotFoundException('Not found');
    const config = readPaymentConfig(tenant.settings);
    const plans = await this.db.plan.findMany({ where: { tenantId: tenant.id, isActive: true }, orderBy: [{ price: 'asc' }, { code: 'asc' }] });
    return {
      name: tenant.name,
      currency: tenant.currency,
      acceptingPayments: config.toAccount !== '',
      payTo: config.toAccount ? { account: config.toAccount, title: config.accountTitle } : null,
      plans: plans.map(presentPlan),
    };
  }

  /** A customer starts buying a plan through the captive portal. Public. */
  async startPortalPurchase(slug: string, input: PortalPurchase) {
    const tenant = await this.db.tenant.findFirst({ where: { slug, status: 'ACTIVE' } });
    if (!tenant) throw new NotFoundException('Not found');
    const plan = await this.db.plan.findFirst({ where: { id: input.planId, tenantId: tenant.id, isActive: true } });
    if (!plan) throw new NotFoundException('Plan not found');
    const config = readPaymentConfig(tenant.settings);
    if (!config.toAccount) throw new ConflictException('This provider is not accepting payments yet');
    const ref = await this.createReference({
      tenantId: tenant.id,
      type: 'ONLINE_SALE',
      amount: plan.price,
      ttlMinutes: config.referenceTtlMinutes,
      portalContext: { planId: plan.id, mac: input.mac ?? null, nasId: input.nasId ?? null, ip: input.ip ?? null },
    });
    return { ...ref, plan: presentPlan(plan), payTo: { account: config.toAccount, title: config.accountTitle } };
  }

  /** A reseller asks to add money to their wallet; they pay, upload the receipt, an admin approves. */
  async startTopup(user: AuthUser, amount: string) {
    const resellerId = resellerScope(user);
    if (!resellerId) throw new BadRequestException('Only a reseller tops up a wallet');
    const tenantId = tenantScope(user);
    const tenant = await this.db.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const config = readPaymentConfig(tenant.settings);
    if (!config.toAccount) throw new ConflictException('The provider has not set a receiving account yet');
    const ref = await this.createReference({ tenantId, resellerId, type: 'TOPUP', amount: new Decimal(amount), ttlMinutes: config.referenceTtlMinutes, createdBy: user.id });
    return { ...ref, payTo: { account: config.toAccount, title: config.accountTitle } };
  }

  private async createReference(o: {
    tenantId: string;
    resellerId?: string;
    type: 'ONLINE_SALE' | 'TOPUP';
    amount: Decimal;
    ttlMinutes: number;
    portalContext?: Prisma.InputJsonValue;
    createdBy?: string;
  }) {
    const expiresAt = new Date(Date.now() + o.ttlMinutes * 60_000);
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.db.$transaction(async (tx) => {
          const ledger = await tx.transaction.create({
            data: {
              tenantId: o.tenantId,
              resellerId: o.resellerId ?? null,
              type: o.type,
              status: 'PENDING',
              amount: o.amount,
              idempotencyKey: `ref:${randomUUID()}`,
              portalContext: o.portalContext,
              createdBy: o.createdBy ?? null,
            },
          });
          const ref = await tx.paymentReference.create({
            data: { tenantId: o.tenantId, transactionId: ledger.id, code: generateCode({ length: 6 }), amount: o.amount, purpose: o.type, expiresAt },
          });
          return { id: ref.id, code: ref.code, amount: fmt(ref.amount)!, kind: o.type, expiresAt: ref.expiresAt, status: ref.status };
        });
      } catch (e) {
        // The 6-character code is short on purpose (people type it); a clash inside the tenant is retried.
        if (isUniqueViolation(e) && attempt < 5) continue;
        throw e;
      }
    }
  }

  /** What settling an online sale does: create the voucher and note its code on the ledger row. */
  private async deliverOnlineSale(tx: Prisma.TransactionClient, transactionId: string): Promise<void> {
    const ledger = await tx.transaction.findUniqueOrThrow({ where: { id: transactionId } });
    const ctx = (ledger.portalContext ?? {}) as { planId?: string };
    const plan = ctx.planId ? await tx.plan.findUnique({ where: { id: ctx.planId } }) : null;
    if (!plan) throw new Error(`Online sale ${transactionId} has no plan to deliver`);
    const [code] = await createVoucherBatch(tx, {
      tenantId: ledger.tenantId,
      planId: plan.id,
      radiusGroup: plan.radiusGroup,
      batchId: null,
      quantity: 1,
      soldAt: new Date(),
    });
    // voucherId is immutable on a ledger row; meta may still change until it settles.
    await tx.transaction.update({
      where: { id: transactionId },
      data: { meta: { ...(ledger.meta as object | null), voucherCode: code, planCode: plan.code } },
    });
  }

  // -------------------------------------------------------------- receipts

  /** The customer uploads the Bankak receipt for a reference. Public: the reference id is the secret. */
  async uploadReceipt(referenceId: string, trxId: string, body: unknown) {
    const ref = await this.db.paymentReference.findUnique({ where: { id: referenceId } });
    if (!ref) throw new NotFoundException('Payment not found');
    if (ref.status === 'PAID') throw conflict(ErrorCode.PAYMENT_ALREADY_COMPLETE, 'This payment is already complete');
    if (ref.status === 'AWAITING_REVIEW') throw conflict(ErrorCode.RECEIPT_ALREADY_PENDING, 'A receipt is already waiting for review');
    if (ref.status === 'CANCELLED' || ref.status === 'EXPIRED' || ref.expiresAt <= new Date()) {
      throw new CodedHttpException(HttpStatus.GONE, ErrorCode.PAYMENT_EXPIRED, 'This payment has expired; start a new one');
    }
    if ((await this.db.paymentReceipt.count({ where: { referenceId } })) >= MAX_RECEIPTS_PER_REFERENCE) {
      throw conflict(ErrorCode.RECEIPT_TOO_MANY, 'Too many receipts were uploaded for this payment; contact the provider');
    }

    let image;
    try {
      image = checkReceiptImage(Buffer.isBuffer(body) ? body : Buffer.alloc(0));
    } catch (e) {
      if (e instanceof ReceiptImageError) throw this.imageProblem(e);
      throw e;
    }

    const storageKey = `receipts/${ref.tenantId}/${referenceId}/${image.sha256}.${image.ext}`;
    await this.store.put(storageKey, image.data, image.mime); // keyed by content: a retry overwrites itself

    const parsed = await this.readImage(image.data);

    let receiptId: string;
    try {
      receiptId = await this.db.$transaction(async (tx) => {
        // Serialize with an admin acting on the same reference.
        await tx.$queryRaw`SELECT id FROM "PaymentReference" WHERE id = ${referenceId}::uuid FOR UPDATE`;
        const fresh = await tx.paymentReference.findUniqueOrThrow({ where: { id: referenceId } });
        if (fresh.status !== 'OPEN') throw conflict(ErrorCode.PAYMENT_NOT_OPEN, 'This payment can no longer take a receipt');
        const receipt = await tx.paymentReceipt.create({
          data: {
            tenantId: ref.tenantId,
            referenceId,
            storageKey,
            mimeType: image.mime,
            sizeBytes: image.data.length,
            sha256: image.sha256,
            claimedTrxId: trxId,
            parsed: parsed as unknown as Prisma.InputJsonValue,
          },
        });
        await tx.paymentReference.update({ where: { id: referenceId }, data: { status: 'AWAITING_REVIEW' } });
        return receipt.id;
      });
    } catch (e) {
      // The two partial unique indexes: one live payment per Trx. ID and per image.
      if (isUniqueViolation(e) || String((e as Error)?.message).includes('PaymentReceipt_')) {
        throw conflict(ErrorCode.RECEIPT_DUPLICATE_TRX, 'This receipt or Trx. ID was already used for a payment');
      }
      throw e;
    }

    const outcome = await this.payments.tryAutoSettle(receiptId);
    if (outcome.outcome !== 'settled') {
      const key = process.env.SECRET_ENCRYPTION_KEY;
      void notifyTelegram(this.db, ref.tenantId, 'receipt', 'A payment receipt is waiting for your review.', { box: key ? new SecretBox(key) : null });
    }
    return { receiptId, status: outcome.outcome === 'settled' ? 'PAID' : 'AWAITING_REVIEW' };
  }

  /**
   * What the image says, as far as it can be read. Never blocks an upload: when there is no reader, or it
   * fails, every field stays unknown, so no automatic check passes and a person decides.
   */
  private async readImage(image: Buffer): Promise<ParsedReceipt> {
    if (!this.ocr) return UNREAD;
    try {
      return await readReceipt(this.ocr, image);
    } catch (e) {
      this.logger.warn(`Could not read a receipt image: ${e instanceof Error ? e.message : String(e)}`);
      return UNREAD;
    }
  }

  /**
   * Proposes statement lines from a screenshot of the bank's statement. Nothing is stored: an admin checks
   * the lines against the screenshot and submits the right ones to POST /payments/statement-lines.
   */
  async previewStatement(body: unknown) {
    if (!this.ocr) throw new ServiceUnavailableException('Reading screenshots is not switched on on this server');
    let image;
    try {
      image = checkReceiptImage(Buffer.isBuffer(body) ? body : Buffer.alloc(0));
    } catch (e) {
      if (e instanceof ReceiptImageError) throw this.imageProblem(e);
      throw e;
    }
    let parsed;
    try {
      parsed = await readStatement(this.ocr, image.data);
    } catch (e) {
      this.logger.warn(`Could not read a statement image: ${e instanceof Error ? e.message : String(e)}`);
      throw new BadRequestException('The image could not be read');
    }
    return {
      lines: parsed.lines.map((l) => ({
        postedOn: l.postedOn,
        amount: (l.amountMinor / 100).toFixed(2),
        kind: l.kind === 'fee' ? 'FEE' : 'TRANSFER',
        trxId: l.trxId,
        description: l.rawText,
      })),
      issues: parsed.issues.map((i) => ({ code: i.code, message: i.message, text: i.rawText })),
      note: 'Check every line against the screenshot, then submit the correct ones to POST /payments/statement-lines.',
    };
  }

  private imageProblem(e: ReceiptImageError): Error {
    if (e.code === 'too_large') return new PayloadTooLargeException(e.message);
    if (e.code === 'unsupported_type') return new UnsupportedMediaTypeException(e.message);
    return new BadRequestException(e.message);
  }

  /** Polled by the customer's page. Delivers the voucher code once the payment is settled. */
  async status(referenceId: string) {
    const ref = await this.db.paymentReference.findUnique({ where: { id: referenceId } });
    if (!ref) throw new NotFoundException('Payment not found');
    const expired = ref.status === 'OPEN' && ref.expiresAt <= new Date();
    const status = expired ? 'EXPIRED' : ref.status;
    const out: Record<string, unknown> = { id: ref.id, code: ref.code, amount: fmt(ref.amount), kind: ref.purpose, status, expiresAt: ref.expiresAt };
    const lastReceipt = await this.db.paymentReceipt.findFirst({ where: { referenceId }, orderBy: { uploadedAt: 'desc' } });
    if (lastReceipt?.decision === 'REJECTED') out.rejectReason = lastReceipt.rejectReason;
    if (ref.status === 'PAID' && ref.purpose === 'ONLINE_SALE') {
      const ledger = await this.db.transaction.findUnique({ where: { id: ref.transactionId } });
      const meta = (ledger?.meta ?? {}) as { voucherCode?: string };
      if (meta.voucherCode) {
        // The card the customer holds now: the one sold, or the one given in its place.
        let v = await this.db.voucher.findUnique({ where: { username: meta.voucherCode }, select: { username: true, replacedById: true } });
        while (v?.replacedById) v = await this.db.voucher.findUnique({ where: { id: v.replacedById }, select: { username: true, replacedById: true } });
        out.voucher = { code: v?.username ?? meta.voucherCode };
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- admin

  async listReceipts(user: AuthUser, q: ListReceipts) {
    const where: Prisma.PaymentReceiptWhereInput = {};
    if (q.decision !== 'ALL') where.decision = q.decision;
    if (q.trxId) where.claimedTrxId = q.trxId;
    if (q.from || q.to) where.uploadedAt = { ...(q.from && { gte: khartoumDayStart(q.from) }), ...(q.to && { lt: khartoumDayEnd(q.to) }) };
    Object.assign(where, tenantWhere(user, q.tenantId));
    // The review queue is oldest first, so nothing waits forever; looking back through decided receipts is newest first.
    const dir = q.decision === 'PENDING' ? 'asc' : 'desc';
    const rows = await this.db.paymentReceipt.findMany({
      where,
      include: { reference: true },
      orderBy: [{ uploadedAt: dir }, { id: dir }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const page = pageOf(rows, q.limit);
    // What the customer was buying and from which device: kept on the payment's ledger row.
    const ledger = await this.db.transaction.findMany({ where: { id: { in: page.items.map((r) => r.reference.transactionId) } }, select: { id: true, portalContext: true } });
    const contextOf = new Map(ledger.map((l) => [l.id, (l.portalContext ?? {}) as { planId?: string; mac?: string | null }]));
    const planIds = [...new Set([...contextOf.values()].flatMap((c) => (c.planId ? [c.planId] : [])))];
    const plans = planIds.length ? await this.db.plan.findMany({ where: { id: { in: planIds } }, select: { id: true, code: true, name: true } }) : [];
    const planOf = new Map(plans.map((p) => [p.id, p]));
    return {
      items: page.items.map((r) => {
        const ctx = contextOf.get(r.reference.transactionId);
        const plan = ctx?.planId ? planOf.get(ctx.planId) : undefined;
        return {
          id: r.id,
          claimedTrxId: r.claimedTrxId,
          decision: r.decision,
          rejectReason: r.rejectReason,
          checks: r.reviewNotes,
          parsed: r.parsed,
          uploadedAt: r.uploadedAt,
          reviewedAt: r.reviewedAt,
          reviewedBy: r.reviewedBy,
          imageUrl: `/payments/receipts/${r.id}/image`,
          plan: plan ? { id: plan.id, code: plan.code, name: plan.name } : null,
          customerMac: ctx?.mac ?? null,
          reference: { id: r.reference.id, code: r.reference.code, kind: r.reference.purpose, amount: fmt(r.reference.amount), status: r.reference.status, expiresAt: r.reference.expiresAt },
        };
      }),
      nextCursor: page.nextCursor,
    };
  }

  async receiptImage(user: AuthUser, id: string) {
    const r = await this.findReceipt(user, id);
    const blob = await this.store.get(r.storageKey);
    if (!blob) throw new NotFoundException('The image is missing from storage');
    return blob;
  }

  async approve(user: AuthUser, id: string) {
    const r = await this.findReceipt(user, id);
    try {
      return await this.payments.approve(r.id, user.id);
    } catch (e) {
      throw this.mapPaymentError(e);
    }
  }

  async reject(user: AuthUser, id: string, reason: string) {
    const r = await this.findReceipt(user, id);
    try {
      await this.payments.reject(r.id, user.id, reason);
    } catch (e) {
      throw this.mapPaymentError(e);
    }
    return { status: 'REJECTED' };
  }

  private async findReceipt(user: AuthUser, id: string) {
    const r = await this.db.paymentReceipt.findFirst({
      where: { id, ...tenantWhere(user) },
    });
    if (!r) throw new NotFoundException('Receipt not found');
    return r;
  }

  private mapPaymentError(e: unknown): Error {
    if (e instanceof PaymentError) {
      return e.code === 'receipt_not_found' || e.code === 'reference_not_found' ? new NotFoundException(e.message) : new ConflictException(e.message);
    }
    return e as Error;
  }

  // -------------------------------------------------------- statement lines

  /**
   * An admin enters credit lines read off the bank statement. They are confirmed on entry
   * (a person typed them), and any waiting receipt with a matching Trx. ID is re-checked.
   */
  async addStatementLines(user: AuthUser, input: StatementLines) {
    const tenantId = tenantScope(user, input.tenantId);
    const now = new Date();
    const prepared = input.lines.map((l) => {
      const amountMinor = new Decimal(l.amount).times(100).toNumber();
      return { ...l, amountMinor, lineHash: hashLine(l.postedOn, amountMinor, l.trxId) };
    });
    const created = await this.db.bankStatementLine.createManyAndReturn({
      data: prepared.map((l) => ({
        tenantId,
        imageKey: 'manual',
        postedOn: new Date(`${l.postedOn}T00:00:00Z`),
        amount: l.amount,
        kind: l.kind,
        trxId: l.trxId,
        rawText: l.description,
        lineHash: l.lineHash,
        confirmedAt: now,
        confirmedBy: user.id,
      })),
      skipDuplicates: true, // overlapping screenshots repeat lines
    });
    const records: StatementLineRecord[] = created.map((c) => ({
      id: c.id,
      tenantId,
      postedOn: c.postedOn.toISOString().slice(0, 10),
      amountMinor: new Decimal(c.amount).times(100).toNumber(),
      kind: c.kind === 'FEE' ? 'fee' : 'transfer',
      trxId: c.trxId,
      lineHash: c.lineHash,
      rawText: c.rawText,
      status: c.status,
      confirmed: true,
    }));
    const outcomes = await this.payments.onStatementConfirmed(tenantId, records);
    await this.audit.record({ tenantId, actor: user.id, action: 'statement.lines-added', entity: 'Tenant', entityId: tenantId, meta: { added: created.length, duplicates: input.lines.length - created.length } });
    return {
      added: created.length,
      duplicates: input.lines.length - created.length,
      settled: [...outcomes.values()].filter((o) => o.outcome === 'settled').length,
    };
  }

  // --------------------------------------------------------------- settings

  async getSettings(user: AuthUser, tenantId?: string) {
    const id = tenantScope(user, tenantId);
    return readPaymentConfig((await this.db.tenant.findUniqueOrThrow({ where: { id } })).settings);
  }

  async updateSettings(user: AuthUser, input: PaymentSettings) {
    const tenantId = tenantScope(user, input.tenantId);
    const { tenantId: _t, ...changes } = input;
    const tenant = await this.db.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const settings = { ...(tenant.settings as object | null), ...changes };
    await this.db.tenant.update({ where: { id: tenantId }, data: { settings } });
    await this.audit.record({ tenantId, actor: user.id, action: 'tenant.payment-settings', entity: 'Tenant', entityId: tenantId, meta: { changed: Object.keys(changes) } });
    return readPaymentConfig(settings);
  }
}
