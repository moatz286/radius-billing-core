import {
  DATE_RE,
  normalizeDigits,
  toIsoDate,
  toMinor,
  TRX_RE,
  type OcrLine,
} from './ocr-common.js';

export type ReceiptStatus = 'success' | 'other';

export interface ParsedReceipt {
  /** The operation number, shown as "Trx. ID" / "رقم العملية". */
  trxId: string | null;
  /** Positive amount in minor units (1 SDG = 100). */
  amountMinor: number | null;
  /** Date shown on the receipt, in Khartoum local time (YYYY-MM-DD). */
  localDate: string | null;
  /** HH:MM:SS, null when the OCR missed the time. */
  localTime: string | null;
  /** UTC instant of the transfer; null unless date and time were both read. */
  occurredAt: string | null;
  /** Account numbers without spaces; first = sender, second = receiver. */
  fromAccount: string | null;
  toAccount: string | null;
  /** Only the English Transaction Details screen has a status. Null = the
   *  screen has none (or it was unreadable), so success is unverified. */
  status: ReceiptStatus | null;
  issues: ReceiptIssue[];
}

export interface ReceiptIssue {
  code:
    | 'missing_trx_id'
    | 'ambiguous_trx_id'
    | 'missing_amount'
    | 'ambiguous_amount'
    | 'missing_date'
    | 'missing_time'
    | 'missing_accounts'
    | 'conflicting_reads';
  message: string;
}

/** Sudan has been on UTC+2 all year since 2017, with no daylight saving. */
const KHARTOUM_UTC_OFFSET_HOURS = 2;

const TIME_RE = /(?<!\d)(\d{1,2}):(\d{2}):(\d{2})(?!\d)/;
// Four groups of four digits, e.g. "1000 2000 3000 0001".
const ACCOUNT_RE = /(?<!\d)(\d{4})\s(\d{4})\s(\d{4})\s(\d{4})(?!\d)/g;
// Receipt amounts always carry two decimals: "95,000.00" or "95000.00".
const AMOUNT_RE = /(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})(?!\d)/g;
const STATUS_RE = /\bstatus\b\s*[:-]?\s*([A-Za-z]+)/i;
const MINUS_CHARS = '-−–—';

/**
 * Parse OCR lines of a Bankak receipt: the English Transaction Details screen,
 * the green English "Funds Transfer" screen, or the mirrored Arabic one.
 *
 * Fields are found by their shape, not by their label, because the Arabic
 * labels are often garbled by an English-only OCR model. Amounts must be
 * positive and carry two decimals; signed or negative numbers (a "-1000"
 * from a balance or fee row) are ignored.
 */
export function parseReceiptOcr(ocr: OcrLine[]): ParsedReceipt {
  const lines = [...ocr]
    .sort((a, b) => a.top - b.top)
    .map((l) => normalizeDigits(l.text).trim())
    .filter(Boolean);
  const issues: ReceiptIssue[] = [];

  // Trx. ID: every standalone 11-digit run. Account numbers are spaced in
  // groups of four, so they never match.
  const trxIds = new Set<string>();
  for (const l of lines) {
    const m = TRX_RE.exec(l);
    if (m) trxIds.add(m[1]);
  }
  let trxId: string | null = null;
  if (trxIds.size === 1) trxId = [...trxIds][0];
  else if (trxIds.size === 0)
    issues.push({ code: 'missing_trx_id', message: 'No Trx. ID found.' });
  else
    issues.push({
      code: 'ambiguous_trx_id',
      message: 'More than one number looks like a Trx. ID.',
    });

  // Amount: positive, two-decimal numbers that are not signed negative.
  const amounts = new Set<number>();
  for (const l of lines) {
    for (const m of l.matchAll(AMOUNT_RE)) {
      const before = l.slice(0, m.index).trimEnd().slice(-1);
      if (before && MINUS_CHARS.includes(before)) continue;
      const minor = toMinor(m[1], m[2]);
      if (minor > 0) amounts.add(minor);
    }
  }
  let amountMinor: number | null = null;
  if (amounts.size === 1) amountMinor = [...amounts][0];
  else if (amounts.size === 0)
    issues.push({ code: 'missing_amount', message: 'No positive amount found.' });
  else
    issues.push({
      code: 'ambiguous_amount',
      message: 'More than one positive amount found.',
    });

  // Date and time.
  let localDate: string | null = null;
  let localTime: string | null = null;
  for (const l of lines) {
    const d = DATE_RE.exec(l);
    if (!d) continue;
    localDate = toIsoDate(d[1], d[2], d[3]);
    const t = TIME_RE.exec(l);
    if (localDate && t) {
      localTime = `${t[1].padStart(2, '0')}:${t[2]}:${t[3]}`;
    }
    break;
  }
  let occurredAt: string | null = null;
  if (!localDate) {
    issues.push({ code: 'missing_date', message: 'No date found.' });
  } else if (!localTime) {
    issues.push({
      code: 'missing_time',
      message: 'Date found but not the time; retry on a crop of that row.',
    });
  } else {
    const [y, mo, d] = localDate.split('-').map(Number);
    const [h, mi, s] = localTime.split(':').map(Number);
    occurredAt = new Date(
      Date.UTC(y, mo - 1, d, h - KHARTOUM_UTC_OFFSET_HOURS, mi, s),
    ).toISOString();
  }

  // Accounts, in reading order: sender first, receiver second.
  const accounts: string[] = [];
  for (const l of lines) {
    for (const m of l.matchAll(ACCOUNT_RE)) accounts.push(m[1] + m[2] + m[3] + m[4]);
  }
  if (accounts.length < 2) {
    issues.push({
      code: 'missing_accounts',
      message: 'Fewer than two account numbers found.',
    });
  }

  // Status exists only on the English Transaction Details screen.
  let status: ReceiptStatus | null = null;
  for (const l of lines) {
    const m = STATUS_RE.exec(l);
    if (m) {
      status = /^success/i.test(m[1]) ? 'success' : 'other';
      break;
    }
  }

  return {
    trxId,
    amountMinor,
    localDate,
    localTime,
    occurredAt,
    fromAccount: accounts[0] ?? null,
    toAccount: accounts[1] ?? null,
    status,
    issues,
  };
}
