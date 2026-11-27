import { Prisma, type PrismaClient } from '@app/database';
import type {
  AuditEntry,
  Check,
  PaymentKind,
  PaymentReceiptRecord,
  PaymentReference,
  PaymentRepo,
  PaymentUnitOfWork,
  ReceiptDecision,
  ReferenceStatus,
  SettleEffect,
  StatementLineRecord,
  TenantPaymentSettings,
} from './payment-types.js';
import type { ParsedReceipt } from './receipt-parser.js';

type Tx = Prisma.TransactionClient;

const toMinor = (d: Prisma.Decimal): number => d.times(100).toDecimalPlaces(0).toNumber();
const fromMinor = (m: number): Prisma.Decimal => new Prisma.Decimal(m).div(100);
const isoDay = (d: Date): string => d.toISOString().slice(0, 10);

const KINDS: readonly string[] = ['TOPUP', 'VOUCHER_SALE', 'ONLINE_SALE'];

/** Payment storage on Prisma. Built per transaction by PrismaPaymentUnitOfWork. */
export class PrismaPaymentRepo implements PaymentRepo {
  constructor(readonly tx: Tx) {}

  async getReference(id: string, lock: boolean): Promise<PaymentReference | null> {
    if (lock) {
      // Serialize concurrent settles of the same reference.
      await this.tx.$queryRaw`SELECT id FROM "PaymentReference" WHERE id = ${id}::uuid FOR UPDATE`;
    }
    const r = await this.tx.paymentReference.findUnique({ where: { id } });
    if (!r) return null;
    if (!KINDS.includes(r.purpose)) {
      throw new Error(`Reference ${id} has unsupported purpose ${r.purpose}.`);
    }
    return {
      id: r.id,
      tenantId: r.tenantId,
      transactionId: r.transactionId,
      kind: r.purpose as PaymentKind,
      amountMinor: toMinor(r.amount),
      status: r.status,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
    };
  }

  async getReceipt(id: string): Promise<PaymentReceiptRecord | null> {
    const r = await this.tx.paymentReceipt.findUnique({ where: { id } });
    return r ? this.receipt(r) : null;
  }

  async getTenantSettings(tenantId: string): Promise<TenantPaymentSettings> {
    const t = await this.tx.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const s = (t.settings ?? {}) as Record<string, unknown>;
    return {
      toAccount: typeof s.toAccount === 'string' ? s.toAccount : '',
      // Off unless the tenant switched it on explicitly.
      autoSettleExactMatches: s.autoSettleExactMatches === true,
    };
  }

  async findStatementLines(tenantId: string, trxId: string): Promise<StatementLineRecord[]> {
    const rows = await this.tx.bankStatementLine.findMany({ where: { tenantId, trxId } });
    return rows.map((l) => ({
      id: l.id,
      tenantId: l.tenantId,
      postedOn: isoDay(l.postedOn),
      amountMinor: toMinor(l.amount),
      kind: l.kind === 'FEE' ? 'fee' : 'transfer',
      trxId: l.trxId,
      lineHash: l.lineHash,
      rawText: l.rawText,
      status: l.status,
      confirmed: l.confirmedAt !== null,
    }));
  }

  async findPendingReceiptsByTrxId(tenantId: string, trxId: string): Promise<PaymentReceiptRecord[]> {
    const rows = await this.tx.paymentReceipt.findMany({
      where: { tenantId, claimedTrxId: trxId, decision: 'PENDING' },
    });
    return rows.map((r) => this.receipt(r));
  }

  countOtherClaims(tenantId: string, trxId: string, exceptReceiptId: string): Promise<number> {
    return this.tx.paymentReceipt.count({
      where: {
        tenantId,
        claimedTrxId: trxId,
        id: { not: exceptReceiptId },
        decision: { not: 'REJECTED' },
      },
    });
  }

  async setReferenceStatus(id: string, status: ReferenceStatus): Promise<void> {
    await this.tx.paymentReference.update({ where: { id }, data: { status } });
  }

  async setReceiptDecision(
    id: string,
    decision: ReceiptDecision,
    extra: { reviewedBy: string; reason?: string | null },
  ): Promise<void> {
    await this.tx.paymentReceipt.update({
      where: { id },
      data: {
        decision,
        rejectReason: extra.reason ?? null,
        reviewedBy: extra.reviewedBy,
        reviewedAt: new Date(),
      },
    });
  }

  async recordProviderPayment(transactionId: string, provider: string, providerRef: string): Promise<void> {
    await this.tx.transaction.update({ where: { id: transactionId }, data: { provider, providerRef } });
  }

  async closePendingReceipts(referenceId: string, reviewedBy: string, reason: string): Promise<void> {
    await this.tx.paymentReceipt.updateMany({
      where: { referenceId, decision: 'PENDING' },
      data: { decision: 'REJECTED', rejectReason: reason, reviewedBy, reviewedAt: new Date() },
    });
  }

  async saveReviewNotes(receiptId: string, checks: Check[]): Promise<void> {
    await this.tx.paymentReceipt.update({
      where: { id: receiptId },
      data: { reviewNotes: checks as unknown as Prisma.InputJsonValue },
    });
  }

  async markLineMatched(lineId: string, receiptId: string): Promise<void> {
    await this.tx.bankStatementLine.update({
      where: { id: lineId },
      data: { status: 'MATCHED', receiptId },
    });
  }

  async recordAudit(e: AuditEntry): Promise<void> {
    await this.tx.auditLog.create({
      data: {
        tenantId: e.tenantId,
        actor: e.actor,
        action: e.action,
        entity: 'PaymentReference',
        entityId: e.referenceId,
        meta: {
          receiptId: e.receiptId,
          method: e.method,
          providerRef: e.providerRef ?? null,
          statementLineId: e.statementLineId ?? null,
          reason: e.reason ?? null,
          checks: e.checks ?? null,
        } as unknown as Prisma.InputJsonValue,
      },
    });
  }

  private receipt(r: {
    id: string; tenantId: string; referenceId: string; claimedTrxId: string;
    parsed: Prisma.JsonValue; decision: ReceiptDecision;
    rejectReason: string | null; reviewNotes: Prisma.JsonValue | null;
  }): PaymentReceiptRecord {
    return {
      id: r.id,
      tenantId: r.tenantId,
      referenceId: r.referenceId,
      claimedTrxId: r.claimedTrxId,
      parsed: r.parsed as unknown as ParsedReceipt,
      decision: r.decision,
      rejectReason: r.rejectReason,
      reviewNotes: (r.reviewNotes as unknown as Check[] | null) ?? null,
    };
  }
}

/**
 * One database transaction per call. The reference row is locked by
 * PaymentRepo.getReference(id, true); everything else is read-committed.
 */
export class PrismaPaymentUnitOfWork implements PaymentUnitOfWork {
  constructor(private readonly db: PrismaClient) {}

  run<T>(fn: (repo: PaymentRepo) => Promise<T>): Promise<T> {
    return this.db.$transaction((tx) => fn(new PrismaPaymentRepo(tx)), {
      maxWait: 5_000,
      timeout: 15_000,
    });
  }
}

export interface SettleHandlers {
  /** Activate the voucher / plan for a portal purchase. Runs in the settle transaction. */
  onVoucherSale?: (tx: Tx, reference: PaymentReference) => Promise<void>;
  onOnlineSale?: (tx: Tx, reference: PaymentReference) => Promise<void>;
}

/**
 * What a settled payment does in the database: the pending ledger row becomes
 * SUCCEEDED and, for a reseller top-up, the wallet is credited. Sales need a
 * handler; without one the settle fails and rolls back instead of taking money
 * and delivering nothing.
 */
export function createPrismaSettleEffect(handlers: SettleHandlers = {}): SettleEffect {
  return async (repo, reference) => {
    if (!(repo instanceof PrismaPaymentRepo)) {
      throw new Error('createPrismaSettleEffect needs a PrismaPaymentRepo.');
    }
    const tx = repo.tx;
    const ledger = await tx.transaction.findUnique({ where: { id: reference.transactionId } });
    if (!ledger) throw new Error(`Ledger transaction ${reference.transactionId} not found.`);
    if (ledger.status !== 'PENDING') {
      throw new Error(`Ledger transaction is ${ledger.status}, expected PENDING.`);
    }
    if (toMinor(ledger.amount) !== reference.amountMinor) {
      throw new Error('Ledger amount differs from the reference amount.');
    }

    let balanceAfter: Prisma.Decimal | null = null;
    switch (reference.kind) {
      case 'TOPUP': {
        if (!ledger.resellerId) throw new Error('Top-up ledger row has no reseller.');
        const reseller = await tx.reseller.update({
          where: { id: ledger.resellerId },
          data: { balance: { increment: fromMinor(reference.amountMinor) } },
          select: { balance: true },
        });
        balanceAfter = reseller.balance;
        break;
      }
      case 'VOUCHER_SALE':
        if (!handlers.onVoucherSale) throw new Error('No handler for VOUCHER_SALE settlement.');
        await handlers.onVoucherSale(tx, reference);
        break;
      case 'ONLINE_SALE':
        if (!handlers.onOnlineSale) throw new Error('No handler for ONLINE_SALE settlement.');
        await handlers.onOnlineSale(tx, reference);
        break;
    }
    await tx.transaction.update({
      where: { id: ledger.id },
      data: { status: 'SUCCEEDED', balanceAfter },
    });
  };
}
