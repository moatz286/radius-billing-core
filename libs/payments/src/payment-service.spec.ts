import { beforeEach, describe, expect, it } from 'vitest';
import { InMemoryPaymentStore } from './__fixtures__/in-memory-payment-repo.js';
import { receiptArWithDate } from './__fixtures__/receipt-ar.js';
import { statementAr } from './__fixtures__/statement-ar.js';
import { evaluatePayment, khartoumDate } from './payment-matching.js';
import { PaymentError, PaymentService } from './payment-service.js';
import type {
  PaymentReceiptRecord,
  PaymentReference,
  StatementLineRecord,
} from './payment-types.js';
import { parseReceiptOcr } from './receipt-parser.js';
import { creditCandidates, parseStatementOcr } from './statement-parser.js';

const T = 'tenant-1';
// The Arabic receipt: Trx. ID ...001, 50,000.00, 25-Nov-2026 18:33:59 Khartoum.
const parsed = parseReceiptOcr(receiptArWithDate);
const credit = creditCandidates(parseStatementOcr(statementAr).lines).find(
  (l) => l.trxId === '30000000001',
)!;

const reference = (o: Partial<PaymentReference> = {}): PaymentReference => ({
  id: 'ref-1',
  tenantId: T,
  transactionId: 'tx-1',
  kind: 'TOPUP',
  amountMinor: 5000000,
  status: 'AWAITING_REVIEW',
  createdAt: new Date('2026-11-25T16:00:00Z'),
  expiresAt: new Date('2026-11-26T16:00:00Z'),
  ...o,
});
const receipt = (o: Partial<PaymentReceiptRecord> = {}): PaymentReceiptRecord => ({
  id: 'rcpt-1',
  tenantId: T,
  referenceId: 'ref-1',
  claimedTrxId: '30000000001',
  parsed,
  decision: 'PENDING',
  ...o,
});
const line = (o: Partial<StatementLineRecord> = {}): StatementLineRecord => ({
  ...credit,
  id: 'line-1',
  tenantId: T,
  status: 'UNMATCHED',
  confirmed: true,
  ...o,
});

describe('evaluatePayment', () => {
  const base = () => ({
    now: new Date('2026-11-25T17:00:00Z'),
    reference: reference(),
    receipt: parsed,
    typedTrxId: '30000000001',
    tenantToAccount: '4000 5000 6000 0001',
    autoSettleEnabled: true,
    otherClaims: 0,
    statementLines: [line()],
  });
  const result = (ev: ReturnType<typeof evaluatePayment>, code: string) =>
    ev.checks.find((c) => c.code === code)!.result;

  it('settles when receipt and statement agree', () => {
    const ev = evaluatePayment(base());
    expect(ev.action).toBe('settle');
    expect(ev.suggestReject).toBe(false);
    expect(ev.matchedLine?.id).toBe('line-1');
    expect(result(ev, 'status_success')).toBe('unverified'); // Arabic screen
  });

  it('goes to review when auto-settle is off, even if all checks pass', () => {
    const ev = evaluatePayment({ ...base(), autoSettleEnabled: false });
    expect(ev.action).toBe('review');
    expect(ev.suggestReject).toBe(false);
  });

  it('goes to review, not reject, while no statement line exists', () => {
    const ev = evaluatePayment({ ...base(), statementLines: [] });
    expect(ev.action).toBe('review');
    expect(result(ev, 'statement_line')).toBe('unverified');
    expect(ev.suggestReject).toBe(false);
  });

  it.each([
    ['wrong amount on the receipt', { reference: reference({ amountMinor: 5000100 }) }, 'amount_exact'],
    ['wrong destination account', { tenantToAccount: '9999 9999 9999 9999' }, 'to_account'],
    ['typed Trx. ID differs', { typedTrxId: '30000000099' }, 'trx_matches_typed'],
    ['Trx. ID claimed twice', { otherClaims: 1 }, 'trx_unused'],
    ['paid before the reference existed', { reference: reference({ createdAt: new Date('2026-11-25T17:00:00Z'), expiresAt: new Date('2026-11-26T17:00:00Z') }) }, 'within_window'],
    ['paid after expiry', { reference: reference({ createdAt: new Date('2026-11-24T10:00:00Z'), expiresAt: new Date('2026-11-25T10:00:00Z') }) }, 'within_window'],
  ])('suggests reject: %s', (_n, patch, code) => {
    const ev = evaluatePayment({ ...base(), ...patch });
    expect(ev.action).toBe('review');
    expect(ev.suggestReject).toBe(true);
    expect(result(ev, code)).toBe('fail');
  });

  it('fails when the statement credit has a different amount or date', () => {
    const wrongAmt = evaluatePayment({ ...base(), statementLines: [line({ amountMinor: 4900000 })] });
    expect(result(wrongAmt, 'statement_line')).toBe('fail');
    const wrongDay = evaluatePayment({ ...base(), statementLines: [line({ postedOn: '2026-11-24' })] });
    expect(result(wrongDay, 'statement_line')).toBe('fail');
    expect(wrongAmt.action).toBe('review');
  });

  it('never settles from a debit or fee line', () => {
    const ev = evaluatePayment({
      ...base(),
      statementLines: [line({ amountMinor: -5000000 }), line({ kind: 'fee', id: 'l2' })],
    });
    expect(ev.action).toBe('review');
    expect(ev.matchedLine).toBeNull();
  });

  it('blocks auto-settle when the receipt says the transfer is not Success', () => {
    const ev = evaluatePayment({ ...base(), receipt: { ...parsed, status: 'other' } });
    expect(ev.action).toBe('review');
    expect(ev.suggestReject).toBe(true);
  });

  it('uses the statement date (day precision) when the receipt time is unreadable', () => {
    const noTime = { ...parsed, occurredAt: null, localTime: null };
    const ok = evaluatePayment({ ...base(), receipt: noTime });
    expect(result(ok, 'within_window')).toBe('pass');
    const outside = evaluatePayment({
      ...base(),
      receipt: { ...noTime, localDate: null },
      statementLines: [line({ postedOn: '2026-12-30' })],
    });
    expect(result(outside, 'within_window')).toBe('fail');
  });

  it('cannot verify the window with neither a time nor a statement line', () => {
    const ev = evaluatePayment({
      ...base(),
      receipt: { ...parsed, occurredAt: null },
      statementLines: [],
    });
    expect(result(ev, 'within_window')).toBe('unverified');
    expect(ev.action).toBe('review');
  });

  it('refuses to guess between several statement lines', () => {
    const ev = evaluatePayment({
      ...base(),
      statementLines: [line(), line({ id: 'line-2', amountMinor: 5000001 })],
    });
    expect(result(ev, 'statement_line')).toBe('fail');
    expect(ev.action).toBe('review');
  });

  it('khartoumDate rolls over at 22:00 UTC', () => {
    expect(khartoumDate(new Date('2026-11-25T21:59:59Z'))).toBe('2026-11-25');
    expect(khartoumDate(new Date('2026-11-25T22:00:00Z'))).toBe('2026-11-26');
  });
});

describe('PaymentService', () => {
  let store: InMemoryPaymentStore;
  let effects: string[];
  let svc: PaymentService;
  const NOW = new Date('2026-11-25T17:00:00Z');

  const seed = (o: { autoSettle?: boolean; withLine?: boolean } = {}) => {
    store.data.references.set('ref-1', reference());
    store.data.receipts.set('rcpt-1', receipt());
    store.data.settings.set(T, {
      toAccount: '4000 5000 6000 0001',
      autoSettleExactMatches: o.autoSettle ?? true,
    });
    if (o.withLine ?? true) store.data.lines.set('line-1', line());
  };

  beforeEach(() => {
    store = new InMemoryPaymentStore();
    effects = [];
    svc = new PaymentService(
      store,
      async (_repo, ref) => {
        effects.push(ref.id);
      },
      () => NOW,
    );
  });

  it('auto-settles in one transaction and applies the effect once', async () => {
    seed();
    const r = await svc.tryAutoSettle('rcpt-1');
    expect(r).toMatchObject({ outcome: 'settled', statementLineId: 'line-1' });
    expect(store.data.references.get('ref-1')!.status).toBe('PAID');
    expect(store.data.receipts.get('rcpt-1')!.decision).toBe('APPROVED');
    expect(store.data.lines.get('line-1')!.status).toBe('MATCHED');
    expect(effects).toEqual(['ref-1']);
    expect(store.data.audit).toHaveLength(1);
    expect(store.data.audit[0]).toMatchObject({ action: 'payment.settled', actor: 'system', method: 'auto' });
    expect(store.locks).toEqual(['ref-1']); // reference row locked first
  });

  it('is idempotent: a second call settles nothing again', async () => {
    seed();
    await svc.tryAutoSettle('rcpt-1');
    const again = await svc.tryAutoSettle('rcpt-1');
    expect(again).toMatchObject({ outcome: 'skipped' });
    expect(effects).toHaveLength(1);
    expect(store.data.audit).toHaveLength(1);
  });

  it('waits for the statement, then settles when it is confirmed', async () => {
    seed({ withLine: false });
    const first = await svc.tryAutoSettle('rcpt-1');
    expect(first).toMatchObject({ outcome: 'review', suggestReject: false });
    expect(store.data.receipts.get('rcpt-1')!.reviewNotes).toBeTruthy();
    expect(effects).toEqual([]);

    const l = line();
    store.data.lines.set(l.id, l);
    const results = await svc.onStatementConfirmed(T, [l]);
    expect(results.get('rcpt-1')).toMatchObject({ outcome: 'settled' });
    expect(effects).toEqual(['ref-1']);
  });

  it('ignores unconfirmed statement lines', async () => {
    seed({ withLine: false });
    store.data.lines.set('line-1', line({ confirmed: false }));
    expect(await svc.tryAutoSettle('rcpt-1')).toMatchObject({ outcome: 'review' });
  });

  it('keeps payments for admin review when the tenant has auto-settle off', async () => {
    seed({ autoSettle: false });
    expect(await svc.tryAutoSettle('rcpt-1')).toMatchObject({ outcome: 'review' });
    expect(store.data.references.get('ref-1')!.status).toBe('AWAITING_REVIEW');
  });

  it('rolls everything back if the effect fails', async () => {
    seed();
    const failing = new PaymentService(store, async () => { throw new Error('wallet down'); }, () => NOW);
    await expect(failing.tryAutoSettle('rcpt-1')).rejects.toThrow('wallet down');
    expect(store.data.references.get('ref-1')!.status).toBe('AWAITING_REVIEW');
    expect(store.data.receipts.get('rcpt-1')!.decision).toBe('PENDING');
    expect(store.data.lines.get('line-1')!.status).toBe('UNMATCHED');
    expect(store.data.audit).toEqual([]);
  });

  it('does not settle two receipts that claim the same Trx. ID', async () => {
    seed();
    store.data.references.set('ref-2', reference({ id: 'ref-2', transactionId: 'tx-2' }));
    store.data.receipts.set('rcpt-2', receipt({ id: 'rcpt-2', referenceId: 'ref-2' }));
    expect(await svc.tryAutoSettle('rcpt-1')).toMatchObject({ outcome: 'review' });
    expect(await svc.tryAutoSettle('rcpt-2')).toMatchObject({ outcome: 'review' });
    expect(effects).toEqual([]);
  });

  it('admin approval settles even when auto-settle is off, and links the line', async () => {
    seed({ autoSettle: false });
    expect(await svc.approve('rcpt-1', 'admin-7')).toEqual({ outcome: 'settled' });
    expect(store.data.lines.get('line-1')!.status).toBe('MATCHED');
    expect(store.data.audit[0]).toMatchObject({ actor: 'admin-7', method: 'manual' });
  });

  it('admin approval is idempotent', async () => {
    seed({ autoSettle: false });
    await svc.approve('rcpt-1', 'admin-7');
    expect(await svc.approve('rcpt-1', 'admin-7')).toEqual({ outcome: 'already_settled' });
    expect(effects).toHaveLength(1);
  });

  it('admin cannot approve a Trx. ID another payment claims', async () => {
    seed({ autoSettle: false });
    store.data.references.set('ref-2', reference({ id: 'ref-2', transactionId: 'tx-2' }));
    store.data.receipts.set('rcpt-2', receipt({ id: 'rcpt-2', referenceId: 'ref-2' }));
    await expect(svc.approve('rcpt-1', 'admin-7')).rejects.toMatchObject({ code: 'trx_id_already_claimed' });
    expect(effects).toEqual([]);
  });

  it('admin cannot approve into a reference that is not awaiting review', async () => {
    seed({ autoSettle: false });
    store.data.references.get('ref-1')!.status = 'CANCELLED';
    await expect(svc.approve('rcpt-1', 'admin-7')).rejects.toBeInstanceOf(PaymentError);
  });

  it('reject reopens the reference so the customer can upload again', async () => {
    seed();
    await svc.reject('rcpt-1', 'admin-7', 'Wrong account');
    expect(store.data.receipts.get('rcpt-1')).toMatchObject({ decision: 'REJECTED', rejectReason: 'Wrong account' });
    expect(store.data.references.get('ref-1')!.status).toBe('OPEN');
    expect(store.data.audit[0]).toMatchObject({ action: 'payment.rejected', reason: 'Wrong account' });
    await expect(svc.reject('rcpt-1', 'admin-7', 'again')).rejects.toMatchObject({ code: 'receipt_already_decided' });
  });

  it('reject after expiry marks the reference EXPIRED, not OPEN', async () => {
    seed();
    store.data.references.get('ref-1')!.expiresAt = new Date('2026-11-25T16:30:00Z');
    await svc.reject('rcpt-1', 'admin-7', 'late');
    expect(store.data.references.get('ref-1')!.status).toBe('EXPIRED');
  });

  it('a rejected receipt frees the Trx. ID for a corrected upload', async () => {
    seed();
    await svc.reject('rcpt-1', 'admin-7', 'blurry');
    store.data.references.get('ref-1')!.status = 'AWAITING_REVIEW';
    store.data.receipts.set('rcpt-2', receipt({ id: 'rcpt-2' }));
    expect(await svc.tryAutoSettle('rcpt-2')).toMatchObject({ outcome: 'settled' });
  });

  it('reports unknown receipts', async () => {
    seed();
    await expect(svc.tryAutoSettle('nope')).rejects.toMatchObject({ code: 'receipt_not_found' });
  });
});

describe('settleByProvider', () => {
  const NOW = new Date('2026-11-25T17:00:00Z');
  const setup = (ref: Partial<PaymentReference> = {}) => {
    const store = new InMemoryPaymentStore();
    store.data.references.set('ref-1', reference({ status: 'OPEN', ...ref }));
    const effects: string[] = [];
    const service = new PaymentService(store, async (_r, x) => void effects.push(x.id), () => NOW);
    return { store, service, effects };
  };
  const paid = { provider: 'generic-hmac', providerRef: 'P-1', amountMinor: 5000000 };

  it('settles an open reference: paid, delivered once, ledger tagged, audited with no receipt', async () => {
    const { store, service, effects } = setup();
    expect(await service.settleByProvider('ref-1', paid)).toEqual({ outcome: 'settled' });
    expect(store.data.references.get('ref-1')!.status).toBe('PAID');
    expect(effects).toEqual(['ref-1']);
    expect(store.data.providerPayments).toEqual([{ transactionId: 'tx-1', provider: 'generic-hmac', providerRef: 'P-1' }]);
    expect(store.data.audit[0]).toMatchObject({ method: 'provider', receiptId: null, providerRef: 'P-1', actor: 'generic-hmac' });
  });
  it('is a safe no-op the second time, so a retried callback delivers nothing twice', async () => {
    const { service, effects } = setup();
    await service.settleByProvider('ref-1', paid);
    expect(await service.settleByProvider('ref-1', paid)).toEqual({ outcome: 'already_settled' });
    expect(effects).toHaveLength(1);
  });
  it('closes a receipt that was waiting for review, so nobody approves it later', async () => {
    const { store, service } = setup({ status: 'AWAITING_REVIEW' });
    store.data.receipts.set('rcpt-1', receipt());
    await service.settleByProvider('ref-1', paid);
    expect(store.data.receipts.get('rcpt-1')).toMatchObject({ decision: 'REJECTED', rejectReason: 'Paid through generic-hmac' });
  });
  it('refuses a wrong amount, leaving everything as it was', async () => {
    const { store, service, effects } = setup();
    await expect(service.settleByProvider('ref-1', { ...paid, amountMinor: 4999999 })).rejects.toMatchObject({ code: 'amount_mismatch' });
    expect(store.data.references.get('ref-1')!.status).toBe('OPEN');
    expect(effects).toEqual([]);
  });
  it('refuses a cancelled, expired or past-expiry reference, and an unknown one', async () => {
    for (const ref of [{ status: 'CANCELLED' as const }, { status: 'EXPIRED' as const }, { expiresAt: new Date('2026-11-25T16:59:00Z') }]) {
      await expect(setup(ref).service.settleByProvider('ref-1', paid)).rejects.toMatchObject({ code: 'reference_not_payable' });
    }
    await expect(setup().service.settleByProvider('nope', paid)).rejects.toMatchObject({ code: 'reference_not_found' });
  });
  it('locks the reference first', async () => {
    const { store, service } = setup();
    await service.settleByProvider('ref-1', paid);
    expect(store.locks).toEqual(['ref-1']);
  });
});
