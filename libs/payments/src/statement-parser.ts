import { createHash } from 'node:crypto';

/** One text line from OCR, with its vertical position (pixels from the top). */
export interface OcrLine {
  text: string;
  top: number;
}

export type StatementLineKind = 'transfer' | 'fee';

export interface StatementLine {
  /** ISO date (YYYY-MM-DD). The Bankak statement shows no time of day. */
  postedOn: string;
  /** Signed amount in minor units (1 SDG = 100). Credit > 0, debit < 0. */
  amountMinor: number;
  /** 'fee' = Charges / Stamp Duty lines, which repeat the transfer's Trx. ID. */
  kind: StatementLineKind;
  /** Null when the description was cut off or misread. */
  trxId: string | null;
  /** Dedupe key: overlapping screenshots repeat lines. */
  lineHash: string;
  /** The OCR text the line was read from, kept for the admin confirm step. */
  rawText: string;
}

export interface StatementIssue {
  code:
    | 'unreadable_amount'
    | 'orphan_trx_id'
    | 'credit_without_trx_id';
  message: string;
  rawText: string;
}

export interface ParsedStatement {
  lines: StatementLine[];
  /** Things the admin must look at in the confirm step. */
  issues: StatementIssue[];
}

/** Trx. IDs seen on Bankak receipts and statements are 11 digits. A different
 *  length simply fails to match and falls back to manual review. */
export const TRX_ID_LENGTH = 11;

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

// Description words (English and Arabic UI) that mark fee lines.
const FEE_WORDS = ['charges', 'stamp duty', 'العمولة', 'دمغة'];

const DATE_RE = /(\d{1,2})-([A-Za-z]{3})-(\d{4})/;
// A sign directly followed by the amount: "+ 50,000", "-10", "− 95,000.00".
const AMOUNT_RE = /([+\-−–—])\s*(\d[\d,]*)(?:\.(\d{1,2}))?/;
const TRX_RE = new RegExp(`(?<!\\d)(\\d{${TRX_ID_LENGTH}})(?!\\d)`);

/** Arabic-Indic and Persian digits to ASCII. */
export function normalizeDigits(s: string): string {
  return s
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

function toIsoDate(day: string, mon: string, year: string): string | null {
  const m = MONTHS[mon.toLowerCase()];
  const d = Number(day);
  if (!m || d < 1 || d > 31) return null;
  return `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function amountToMinor(
  sign: string,
  whole: string,
  frac: string | undefined,
): number {
  const minor =
    Number(whole.replace(/,/g, '')) * 100 +
    (frac ? Number(frac.padEnd(2, '0')) : 0);
  return sign === '+' ? minor : -minor;
}

export function hashLine(
  postedOn: string,
  amountMinor: number,
  trxId: string | null,
): string {
  return createHash('sha256')
    .update(`${postedOn}|${amountMinor}|${trxId ?? ''}`)
    .digest('hex');
}

/**
 * Parse OCR lines of a Bankak "View Statement" screenshot (English or Arabic).
 *
 * Each card starts with a line holding the date and the signed amount; the
 * description lines below it hold the Trx. ID. The amount may sit left or
 * right of the date (the Arabic screen is mirrored), so neither the order nor
 * the position of '#' is relied on. Lines above the first date line belong to
 * a card cut off by the screenshot edge.
 */
export function parseStatementOcr(ocr: OcrLine[]): ParsedStatement {
  const sorted = [...ocr]
    .sort((a, b) => a.top - b.top)
    .map((l) => ({ ...l, text: normalizeDigits(l.text).trim() }))
    .filter((l) => l.text.length > 0);

  type Card = { dateLine: string; desc: string[] };
  const cards: Card[] = [];
  const orphan: string[] = [];
  let cur: Card | null = null;
  for (const l of sorted) {
    if (DATE_RE.test(l.text)) {
      cur = { dateLine: l.text, desc: [] };
      cards.push(cur);
    } else if (cur) {
      cur.desc.push(l.text);
    } else {
      orphan.push(l.text);
    }
  }

  const lines: StatementLine[] = [];
  const issues: StatementIssue[] = [];

  const orphanText = orphan.join(' ');
  if (TRX_RE.test(orphanText)) {
    issues.push({
      code: 'orphan_trx_id',
      message: 'A card cut off at the top of the screenshot has a Trx. ID but no date or amount.',
      rawText: orphanText,
    });
  }

  for (const card of cards) {
    const dm = DATE_RE.exec(card.dateLine)!;
    const postedOn = toIsoDate(dm[1], dm[2], dm[3]);
    const rest = card.dateLine.replace(dm[0], ' ');
    const am = AMOUNT_RE.exec(rest);
    const rawText = [card.dateLine, ...card.desc].join(' | ');
    if (!postedOn || !am) {
      issues.push({
        code: 'unreadable_amount',
        message: 'Could not read the date or the signed amount.',
        rawText,
      });
      continue;
    }
    const sign = am[1] === '+' ? '+' : '-';
    const amountMinor = amountToMinor(sign, am[2], am[3]);
    const desc = card.desc.join(' ');
    const trxId = TRX_RE.exec(desc)?.[1] ?? null;
    const lower = desc.toLowerCase();
    const kind: StatementLineKind = FEE_WORDS.some((w) => lower.includes(w))
      ? 'fee'
      : 'transfer';
    if (amountMinor > 0 && kind === 'transfer' && !trxId) {
      issues.push({
        code: 'credit_without_trx_id',
        message: 'A credit line has no readable Trx. ID; it cannot be matched.',
        rawText,
      });
    }
    lines.push({
      postedOn,
      amountMinor,
      kind,
      trxId,
      lineHash: hashLine(postedOn, amountMinor, trxId),
      rawText,
    });
  }
  return { lines, issues };
}

/** Lines that may settle a payment: credit transfers with a Trx. ID. */
export function creditCandidates(lines: StatementLine[]): StatementLine[] {
  return lines.filter(
    (l) => l.amountMinor > 0 && l.kind === 'transfer' && l.trxId !== null,
  );
}

/** Adapter for `tesseract <img> - --psm 6 tsv`: words grouped into lines. */
export function ocrLinesFromTsv(tsv: string): OcrLine[] {
  const [header, ...rows] = tsv.split(/\r?\n/).filter(Boolean);
  const col = header.split('\t');
  const ix = (n: string) => col.indexOf(n);
  const groups = new Map<string, { top: number; words: string[] }>();
  for (const row of rows) {
    const c = row.split('\t');
    if (c[ix('level')] !== '5' || !c[ix('text')]?.trim()) continue;
    const key = [c[ix('block_num')], c[ix('par_num')], c[ix('line_num')]].join(':');
    const g = groups.get(key) ?? { top: Number(c[ix('top')]), words: [] };
    g.words.push(c[ix('text')]);
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => ({ top: g.top, text: g.words.join(' ') }));
}
