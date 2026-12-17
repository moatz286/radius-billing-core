import type {
  AuditEntry,
  Check,
  PaymentReceiptRecord,
  PaymentReference,
  PaymentRepo,
  PaymentUnitOfWork,
  ReceiptDecision,
  ReferenceStatus,
  StatementLineRecord,
  TenantPaymentSettings,
} from '../payment-types.js';

interface Data {
  references: Map<string, PaymentReference>;
  receipts: Map<string, PaymentReceiptRecord>;
  lines: Map<string, StatementLineRecord & { receiptId?: string | null }>;
  settings: Map<string, TenantPaymentSettings>;
  audit: AuditEntry[];
  providerPayments: { transactionId: string; provider: string; providerRef: string }[];
}

const emptyData = (): Data => ({
  references: new Map(),
  receipts: new Map(),
  lines: new Map(),
  settings: new Map(),
  audit: [],
  providerPayments: [],
});

/** Test double for the storage port. A failed transaction rolls back fully. */
export class InMemoryPaymentStore implements PaymentUnitOfWork {
  data: Data = emptyData();
  /** Reference ids passed to getReference(lock = true), in order. */
  locks: string[] = [];

  async run<T>(fn: (repo: PaymentRepo) => Promise<T>): Promise<T> {
    const snapshot = structuredClone(this.data);
    try {
      return await fn(this.repo());
    } catch (e) {
      this.data = snapshot;
      throw e;
    }
  }

  private repo(): PaymentRepo {
    return {
      getReference: async (id, lock) => {
        if (lock) this.locks.push(id);
        return this.data.references.get(id) ?? null;
      },
      getReceipt: async (id) => {
        return this.data.receipts.get(id) ?? null;
      },
      getTenantSettings: async (tenantId) => {
        const v = this.data.settings.get(tenantId);
        if (!v) throw new Error('no settings');
        return v;
      },
      findStatementLines: async (tenantId, trxId) => {
        return [...this.data.lines.values()].filter(
          (l) => l.tenantId === tenantId && l.trxId === trxId,
        );
      },
      findPendingReceiptsByTrxId: async (tenantId, trxId) => {
        return [...this.data.receipts.values()].filter(
          (r) => r.tenantId === tenantId && r.claimedTrxId === trxId && r.decision === 'PENDING',
        );
      },
      countOtherClaims: async (tenantId, trxId, except) => {
        return [...this.data.receipts.values()].filter(
          (r) =>
            r.tenantId === tenantId &&
            r.claimedTrxId === trxId &&
            r.id !== except &&
            r.decision !== 'REJECTED',
        ).length;
      },
      setReferenceStatus: async (id, status: ReferenceStatus) => {
        this.data.references.get(id)!.status = status;
      },
      setReceiptDecision: async (id, decision: ReceiptDecision, extra) => {
        const r = this.data.receipts.get(id)!;
        r.decision = decision;
        r.rejectReason = extra.reason ?? null;
      },
      saveReviewNotes: async (id, checks: Check[]) => {
        this.data.receipts.get(id)!.reviewNotes = checks;
      },
      markLineMatched: async (lineId, receiptId) => {
        const l = this.data.lines.get(lineId)!;
        l.status = 'MATCHED';
        l.receiptId = receiptId;
      },
      recordProviderPayment: async (transactionId, provider, providerRef) => {
        this.data.providerPayments.push({ transactionId, provider, providerRef });
      },
      closePendingReceipts: async (referenceId, _by, reason) => {
        for (const r of this.data.receipts.values()) {
          if (r.referenceId === referenceId && r.decision === 'PENDING') {
            r.decision = 'REJECTED';
            r.rejectReason = reason;
          }
        }
      },
      recordAudit: async (entry) => {
        this.data.audit.push(entry);
      },
    };
  }
}
