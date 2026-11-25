import type {
  Check,
  CheckCode,
  CheckResult,
  PaymentReference,
} from './payment-types.js';
import type { ParsedReceipt } from './receipt-parser.js';
import type { StatementLine } from './statement-parser.js';

/** Sudan is UTC+2 all year (no daylight saving since 2017). */
const KHARTOUM_OFFSET_MS = 2 * 60 * 60 * 1000;
/** Phone and server clocks differ a little. */
const CLOCK_SKEW_MS = 2 * 60 * 1000;

/** Calendar date of an instant in Khartoum, as YYYY-MM-DD. */
export function khartoumDate(d: Date): string {
  return new Date(d.getTime() + KHARTOUM_OFFSET_MS).toISOString().slice(0, 10);
}

export const digitsOnly = (s: string) => s.replace(/\D/g, '');

export interface EvaluationInput<L extends StatementLine = StatementLine> {
  now: Date;
  reference: PaymentReference;
  receipt: ParsedReceipt;
  /** The Trx. ID the customer typed. */
  typedTrxId: string;
  tenantToAccount: string;
  autoSettleEnabled: boolean;
  /** Other non-rejected receipts claiming the same Trx. ID. */
  otherClaims: number;
  /** Confirmed, still-unmatched statement lines of this tenant with this Trx. ID. */
  statementLines: L[];
}

export interface Evaluation<L extends StatementLine = StatementLine> {
  /** 'settle' only when every required check passed and auto-settle is on. */
  action: 'settle' | 'review';
  /** At least one check failed outright: the admin should look at rejecting. */
  suggestReject: boolean;
  checks: Check[];
  matchedLine: L | null;
}

// Checks that must all pass before a payment settles without an admin.
// status_success may be 'unverified' (the green screens have no status); the
// statement line is what confirms the money arrived.
const REQUIRED_FOR_AUTO: CheckCode[] = [
  'reference_payable',
  'trx_matches_typed',
  'to_account',
  'amount_exact',
  'trx_unused',
  'statement_line',
  'within_window',
];

/**
 * Decide what to do with an uploaded receipt. Pure: no I/O, no clock reads.
 * It never rejects by itself; failures are reported for the admin.
 */
export function evaluatePayment<L extends StatementLine>(
  input: EvaluationInput<L>,
): Evaluation<L> {
  const { reference, receipt, typedTrxId } = input;
  const checks: Check[] = [];
  const add = (code: CheckCode, result: CheckResult, detail: string) =>
    checks.push({ code, result, detail });

  add(
    'reference_payable',
    reference.status === 'AWAITING_REVIEW' ? 'pass' : 'fail',
    `Reference is ${reference.status}.`,
  );

  if (!receipt.trxId) {
    add('trx_matches_typed', 'unverified', 'No Trx. ID could be read from the image.');
  } else if (receipt.trxId === typedTrxId) {
    add('trx_matches_typed', 'pass', 'Typed Trx. ID equals the receipt.');
  } else {
    add('trx_matches_typed', 'fail', `Receipt says ${receipt.trxId}, customer typed ${typedTrxId}.`);
  }

  if (receipt.status === 'success') add('status_success', 'pass', 'Receipt status is Success.');
  else if (receipt.status === 'other') add('status_success', 'fail', 'Receipt status is not Success.');
  else add('status_success', 'unverified', 'This receipt screen shows no status.');

  if (!receipt.toAccount) {
    add('to_account', 'unverified', 'No destination account could be read.');
  } else if (receipt.toAccount === digitsOnly(input.tenantToAccount)) {
    add('to_account', 'pass', 'Destination is the tenant account.');
  } else {
    add('to_account', 'fail', 'Destination account is not the tenant account.');
  }

  if (receipt.amountMinor === null) {
    add('amount_exact', 'unverified', 'No amount could be read.');
  } else if (receipt.amountMinor === reference.amountMinor) {
    add('amount_exact', 'pass', 'Receipt amount equals the reference amount.');
  } else {
    add('amount_exact', 'fail', `Receipt shows ${receipt.amountMinor / 100}, reference is ${reference.amountMinor / 100}.`);
  }

  add(
    'trx_unused',
    input.otherClaims === 0 ? 'pass' : 'fail',
    input.otherClaims === 0
      ? 'No other payment claims this Trx. ID.'
      : `${input.otherClaims} other payment(s) claim this Trx. ID.`,
  );

  // Statement line: the proof that money arrived.
  const lines = input.statementLines.filter(
    (l) => l.trxId === typedTrxId && l.amountMinor > 0 && l.kind === 'transfer',
  );
  let matchedLine: L | null = null;
  if (lines.length === 0) {
    add('statement_line', 'unverified', 'No confirmed statement line with this Trx. ID yet.');
  } else if (lines.length > 1) {
    add('statement_line', 'fail', 'Several statement lines share this Trx. ID.');
  } else {
    const line = lines[0];
    if (line.amountMinor !== reference.amountMinor) {
      add('statement_line', 'fail', `Statement shows ${line.amountMinor / 100}, reference is ${reference.amountMinor / 100}.`);
    } else if (receipt.localDate && line.postedOn !== receipt.localDate) {
      add('statement_line', 'fail', `Statement date ${line.postedOn} differs from the receipt date ${receipt.localDate}.`);
    } else {
      add('statement_line', 'pass', 'A confirmed statement credit has this Trx. ID and amount.');
      matchedLine = line;
    }
  }

  // Window: after the reference was created, no later than its expiry.
  if (receipt.occurredAt) {
    const t = new Date(receipt.occurredAt).getTime();
    const from = reference.createdAt.getTime() - CLOCK_SKEW_MS;
    const to = reference.expiresAt.getTime() + CLOCK_SKEW_MS;
    add('within_window', t >= from && t <= to ? 'pass' : 'fail',
      t >= from && t <= to ? 'Transfer time is inside the reference window.' : 'Transfer time is outside the reference window.');
  } else if (matchedLine) {
    // Statement has no time of day: compare calendar days only.
    const ok =
      matchedLine.postedOn >= khartoumDate(reference.createdAt) &&
      matchedLine.postedOn <= khartoumDate(reference.expiresAt);
    add('within_window', ok ? 'pass' : 'fail',
      ok ? 'Statement date is inside the reference window (day precision).' : 'Statement date is outside the reference window.');
  } else {
    add('within_window', 'unverified', 'No transfer time or statement date to check.');
  }

  const by = (c: CheckCode) => checks.find((x) => x.code === c)!.result;
  const allRequired = REQUIRED_FOR_AUTO.every((c) => by(c) === 'pass');
  const action =
    input.autoSettleEnabled && allRequired && by('status_success') !== 'fail'
      ? 'settle'
      : 'review';
  const suggestReject = checks.some(
    (c) => c.result === 'fail' && c.code !== 'reference_payable',
  );
  return { action, suggestReject, checks, matchedLine };
}
