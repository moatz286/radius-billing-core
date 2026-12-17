import { evaluatePayment } from './payment-matching.js';
import type {
  Check,
  PaymentReceiptRecord,
  PaymentReference,
  PaymentRepo,
  SettleEffect,
  StatementLineRecord,
  PaymentUnitOfWork,
} from './payment-types.js';

export type PaymentErrorCode =
  | 'receipt_not_found'
  | 'reference_not_found'
  | 'receipt_already_decided'
  | 'reference_not_awaiting_review'
  | 'trx_id_already_claimed'
  | 'reference_not_payable'
  | 'amount_mismatch';

export class PaymentError extends Error {
  constructor(
    readonly code: PaymentErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PaymentError';
  }
}

export type AutoSettleOutcome =
  | { outcome: 'settled'; checks: Check[]; statementLineId: string }
  | { outcome: 'review'; checks: Check[]; suggestReject: boolean }
  | { outcome: 'skipped'; reason: 'receipt_already_decided' | 'already_paid' | 'reference_not_awaiting_review' };

export interface ProviderPayment {
  /** The provider's id, e.g. 'generic-hmac'. */
  provider: string;
  /** Their id for this payment, kept on the ledger row. */
  providerRef: string;
  /** What they say was paid, in minor units. It must equal what the reference asks for. */
  amountMinor: number;
}

export type ApproveOutcome = { outcome: 'settled' | 'already_settled' };

const SYSTEM = 'system';

/**
 * Matching and settling of manually uploaded receipts.
 *
 * Every public method is one transaction. The reference row is locked first,
 * so two receipts, or an auto-settle and an admin click, cannot both pay it.
 * Calling a method again after it succeeded is a safe no-op.
 */
export class PaymentService {
  constructor(
    private readonly uow: PaymentUnitOfWork,
    /** Credits the wallet / activates the voucher, inside the same transaction. */
    private readonly effect: SettleEffect,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /**
   * Call when a receipt is uploaded, and again whenever a statement line it
   * might match is confirmed. Settles only when every check passes and the
   * tenant has auto-settle on; otherwise leaves it for an admin, with the
   * check results saved as review notes.
   */
  tryAutoSettle(receiptId: string): Promise<AutoSettleOutcome> {
    return this.uow.run(async (repo) => {
      const { receipt, reference } = await this.load(repo, receiptId);
      if (receipt.decision !== 'PENDING')
        return { outcome: 'skipped', reason: 'receipt_already_decided' };
      if (reference.status === 'PAID')
        return { outcome: 'skipped', reason: 'already_paid' };
      if (reference.status !== 'AWAITING_REVIEW')
        return { outcome: 'skipped', reason: 'reference_not_awaiting_review' };

      const settings = await repo.getTenantSettings(reference.tenantId);
      const lines = (
        await repo.findStatementLines(reference.tenantId, receipt.claimedTrxId)
      ).filter((l) => l.confirmed && l.status === 'UNMATCHED');
      const ev = evaluatePayment({
        now: this.clock(),
        reference,
        receipt: receipt.parsed,
        typedTrxId: receipt.claimedTrxId,
        tenantToAccount: settings.toAccount,
        autoSettleEnabled: settings.autoSettleExactMatches,
        otherClaims: await repo.countOtherClaims(
          reference.tenantId,
          receipt.claimedTrxId,
          receipt.id,
        ),
        statementLines: lines,
      });

      if (ev.action === 'settle' && ev.matchedLine) {
        await this.settle(repo, reference, receipt, {
          actor: SYSTEM,
          method: 'auto',
          line: ev.matchedLine as StatementLineRecord,
          checks: ev.checks,
        });
        return { outcome: 'settled', checks: ev.checks, statementLineId: ev.matchedLine.id };
      }
      await repo.saveReviewNotes(receipt.id, ev.checks);
      return { outcome: 'review', checks: ev.checks, suggestReject: ev.suggestReject };
    });
  }

  /**
   * Call after an admin confirms statement lines: re-checks every pending
   * receipt that claims one of the new credit lines' Trx. IDs.
   */
  async onStatementConfirmed(
    tenantId: string,
    lines: StatementLineRecord[],
  ): Promise<Map<string, AutoSettleOutcome>> {
    const trxIds = new Set(
      lines
        .filter((l) => l.confirmed && l.amountMinor > 0 && l.kind === 'transfer' && l.trxId)
        .map((l) => l.trxId as string),
    );
    const receiptIds = await this.uow.run(async (repo) => {
      const ids: string[] = [];
      for (const trx of trxIds) {
        for (const r of await repo.findPendingReceiptsByTrxId(tenantId, trx)) ids.push(r.id);
      }
      return ids;
    });
    const results = new Map<string, AutoSettleOutcome>();
    for (const id of receiptIds) results.set(id, await this.tryAutoSettle(id));
    return results;
  }

  /**
   * An admin approves a receipt. The admin may override failed checks, but
   * never the invariants: the reference must still be awaiting review and
   * the Trx. ID must not be claimed by another payment.
   */
  approve(receiptId: string, adminId: string): Promise<ApproveOutcome> {
    return this.uow.run(async (repo) => {
      const { receipt, reference } = await this.load(repo, receiptId);
      if (receipt.decision === 'APPROVED' && reference.status === 'PAID')
        return { outcome: 'already_settled' };
      if (receipt.decision !== 'PENDING')
        throw new PaymentError('receipt_already_decided', 'This receipt was already decided.');
      if (reference.status !== 'AWAITING_REVIEW')
        throw new PaymentError('reference_not_awaiting_review', `Reference is ${reference.status}.`);
      if ((await repo.countOtherClaims(reference.tenantId, receipt.claimedTrxId, receipt.id)) > 0)
        throw new PaymentError('trx_id_already_claimed', 'Another payment claims this Trx. ID.');

      // Link the statement credit when exactly one fits, so it cannot be reused.
      const fits = (await repo.findStatementLines(reference.tenantId, receipt.claimedTrxId)).filter(
        (l) => l.confirmed && l.status === 'UNMATCHED' && l.amountMinor === reference.amountMinor,
      );
      await this.settle(repo, reference, receipt, {
        actor: adminId,
        method: 'manual',
        line: fits.length === 1 ? fits[0] : null,
      });
      return { outcome: 'settled' };
    });
  }

  /**
   * An online provider says this reference was paid. Settles it with no receipt, in one transaction.
   * A repeat for a reference that is already paid is a safe no-op. A wrong amount, or a reference that
   * is cancelled or past its expiry, is refused so a person can look at it: the money is not lost,
   * the callback is kept.
   */
  settleByProvider(referenceId: string, paid: ProviderPayment): Promise<ApproveOutcome> {
    return this.uow.run(async (repo) => {
      const reference = await repo.getReference(referenceId, true);
      if (!reference) throw new PaymentError('reference_not_found', 'Reference not found.');
      if (reference.status === 'PAID') return { outcome: 'already_settled' };
      if (reference.status === 'CANCELLED' || reference.status === 'EXPIRED' || this.clock() >= reference.expiresAt) {
        throw new PaymentError('reference_not_payable', 'The reference is cancelled or expired.');
      }
      if (paid.amountMinor !== reference.amountMinor) {
        throw new PaymentError('amount_mismatch', 'The amount paid differs from the amount owed.');
      }
      await repo.setReferenceStatus(reference.id, 'PAID');
      await repo.closePendingReceipts(reference.id, paid.provider, `Paid through ${paid.provider}`);
      await repo.recordProviderPayment(reference.transactionId, paid.provider, paid.providerRef);
      await this.effect(repo, reference);
      await repo.recordAudit({
        tenantId: reference.tenantId,
        action: 'payment.settled',
        referenceId: reference.id,
        receiptId: null,
        actor: paid.provider,
        method: 'provider',
        providerRef: paid.providerRef,
      });
      return { outcome: 'settled' };
    });
  }

  /** An admin rejects a receipt; the customer may upload again until expiry. */
  reject(receiptId: string, adminId: string, reason: string): Promise<void> {
    return this.uow.run(async (repo) => {
      const { receipt, reference } = await this.load(repo, receiptId);
      if (receipt.decision !== 'PENDING')
        throw new PaymentError('receipt_already_decided', 'This receipt was already decided.');
      await repo.setReceiptDecision(receipt.id, 'REJECTED', { reviewedBy: adminId, reason });
      if (reference.status === 'AWAITING_REVIEW') {
        await repo.setReferenceStatus(
          reference.id,
          this.clock() < reference.expiresAt ? 'OPEN' : 'EXPIRED',
        );
      }
      await repo.recordAudit({
        tenantId: reference.tenantId,
        action: 'payment.rejected',
        referenceId: reference.id,
        receiptId: receipt.id,
        actor: adminId,
        method: 'manual',
        reason,
      });
    });
  }

  private async load(
    repo: PaymentRepo,
    receiptId: string,
  ): Promise<{ receipt: PaymentReceiptRecord; reference: PaymentReference }> {
    const first = await repo.getReceipt(receiptId);
    if (!first) throw new PaymentError('receipt_not_found', 'Receipt not found.');
    const reference = await repo.getReference(first.referenceId, true);
    if (!reference) throw new PaymentError('reference_not_found', 'Reference not found.');
    // Read the receipt again now that the reference is locked: another
    // transaction may have decided it while we waited for the lock.
    const receipt = await repo.getReceipt(receiptId);
    if (!receipt) throw new PaymentError('receipt_not_found', 'Receipt not found.');
    return { receipt, reference };
  }

  private async settle(
    repo: PaymentRepo,
    reference: PaymentReference,
    receipt: PaymentReceiptRecord,
    o: { actor: string; method: 'auto' | 'manual'; line: StatementLineRecord | null; checks?: Check[] },
  ): Promise<void> {
    await repo.setReferenceStatus(reference.id, 'PAID');
    await repo.setReceiptDecision(receipt.id, 'APPROVED', { reviewedBy: o.actor });
    if (o.line) await repo.markLineMatched(o.line.id, receipt.id);
    await this.effect(repo, reference);
    await repo.recordAudit({
      tenantId: reference.tenantId,
      action: 'payment.settled',
      referenceId: reference.id,
      receiptId: receipt.id,
      actor: o.actor,
      method: o.method,
      statementLineId: o.line?.id ?? null,
      checks: o.checks,
    });
  }
}
