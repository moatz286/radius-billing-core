import type { ParsedReceipt } from './receipt-parser.js';
import type { StatementLine } from './statement-parser.js';

export type PaymentKind = 'TOPUP' | 'VOUCHER_SALE' | 'ONLINE_SALE';

/** OPEN: waiting for the customer. AWAITING_REVIEW: receipt uploaded.
 *  A rejection returns the reference to OPEN so the customer can re-upload. */
export type ReferenceStatus =
  | 'OPEN'
  | 'AWAITING_REVIEW'
  | 'PAID'
  | 'EXPIRED'
  | 'CANCELLED';

export interface PaymentReference {
  id: string;
  tenantId: string;
  transactionId: string;
  kind: PaymentKind;
  /** Exact amount owed, in minor units. */
  amountMinor: number;
  status: ReferenceStatus;
  createdAt: Date;
  expiresAt: Date;
}

export type ReceiptDecision = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface PaymentReceiptRecord {
  id: string;
  tenantId: string;
  referenceId: string;
  /** The Trx. ID the customer typed. */
  claimedTrxId: string;
  /** What OCR read from the uploaded image. */
  parsed: ParsedReceipt;
  decision: ReceiptDecision;
  rejectReason?: string | null;
  reviewNotes?: Check[] | null;
}

export interface TenantPaymentSettings {
  /** The tenant's receiving BOK account; spaces are ignored. */
  toAccount: string;
  autoSettleExactMatches: boolean;
}

export type StatementLineStatus = 'UNMATCHED' | 'MATCHED' | 'IGNORED';

export interface StatementLineRecord extends StatementLine {
  id: string;
  tenantId: string;
  status: StatementLineStatus;
  /** True once an admin has confirmed the OCR reading. */
  confirmed: boolean;
}

export type CheckCode =
  | 'reference_payable'
  | 'trx_matches_typed'
  | 'status_success'
  | 'to_account'
  | 'amount_exact'
  | 'trx_unused'
  | 'statement_line'
  | 'within_window';

/** unverified = the data to decide was not available (never counts as pass). */
export type CheckResult = 'pass' | 'fail' | 'unverified';

export interface Check {
  code: CheckCode;
  result: CheckResult;
  detail: string;
}

export interface AuditEntry {
  tenantId: string;
  action: 'payment.settled' | 'payment.rejected';
  referenceId: string;
  /** Null when an online provider confirmed the payment and no receipt was involved. */
  receiptId: string | null;
  /** 'system' for auto-settle, else the admin's user id; the provider's id for a webhook. */
  actor: string;
  method: 'auto' | 'manual' | 'provider';
  providerRef?: string | null;
  statementLineId?: string | null;
  reason?: string | null;
  checks?: Check[];
}

/** Everything the payment flow needs from storage, scoped to ONE transaction. */
export interface PaymentRepo {
  /** `lock` = SELECT ... FOR UPDATE, so two settles cannot race. */
  getReference(id: string, lock: boolean): Promise<PaymentReference | null>;
  getReceipt(id: string): Promise<PaymentReceiptRecord | null>;
  getTenantSettings(tenantId: string): Promise<TenantPaymentSettings>;
  /** Every statement line of the tenant with this Trx. ID, any status. */
  findStatementLines(
    tenantId: string,
    trxId: string,
  ): Promise<StatementLineRecord[]>;
  /** Receipts still PENDING review whose typed Trx. ID is this one. */
  findPendingReceiptsByTrxId(
    tenantId: string,
    trxId: string,
  ): Promise<PaymentReceiptRecord[]>;
  /** Other receipts (not REJECTED) claiming the same Trx. ID. */
  countOtherClaims(
    tenantId: string,
    trxId: string,
    exceptReceiptId: string,
  ): Promise<number>;
  setReferenceStatus(id: string, status: ReferenceStatus): Promise<void>;
  setReceiptDecision(
    id: string,
    decision: ReceiptDecision,
    extra: { reviewedBy: string; reason?: string | null },
  ): Promise<void>;
  saveReviewNotes(receiptId: string, checks: Check[]): Promise<void>;
  markLineMatched(lineId: string, receiptId: string): Promise<void>;
  /** Writes the provider and its reference onto the ledger row of an online payment. */
  recordProviderPayment(transactionId: string, provider: string, providerRef: string): Promise<void>;
  /** Closes receipts still waiting for review on a reference that was paid another way. */
  closePendingReceipts(referenceId: string, reviewedBy: string, reason: string): Promise<void>;
  recordAudit(entry: AuditEntry): Promise<void>;
}

/** Runs `fn` in one database transaction: all of it commits, or none. */
export interface PaymentUnitOfWork {
  run<T>(fn: (repo: PaymentRepo) => Promise<T>): Promise<T>;
}

/** What a settled payment does: credit the wallet, activate the voucher, ...
 *  Runs inside the settle transaction, so a failure rolls everything back. */
export type SettleEffect = (
  repo: PaymentRepo,
  reference: PaymentReference,
) => Promise<void>;
