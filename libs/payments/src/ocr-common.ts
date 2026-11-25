/** One text line from OCR, with its vertical position (pixels from the top). */
export interface OcrLine {
  text: string;
  top: number;
}

/** Trx. IDs seen on Bankak receipts and statements are 11 digits. A different
 *  length simply fails to match and falls back to manual review. */
export const TRX_ID_LENGTH = 11;

/** A standalone Trx. ID: not part of a longer digit run. */
export const TRX_RE = new RegExp(`(?<!\\d)(\\d{${TRX_ID_LENGTH}})(?!\\d)`);

export const DATE_RE = /(\d{1,2})-([A-Za-z]{3})-(\d{4})/;

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

/** Arabic-Indic and Persian digits to ASCII. */
export function normalizeDigits(s: string): string {
  return s
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

/** "25", "Nov", "2026" -> "2026-11-25", or null for an impossible date. */
export function toIsoDate(day: string, mon: string, year: string): string | null {
  const m = MONTHS[mon.toLowerCase()];
  const d = Number(day);
  if (!m || d < 1 || d > 31) return null;
  return `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Unsigned money text to minor units: ("50,000", "50") -> 5000050. */
export function toMinor(whole: string, frac: string | undefined): number {
  return (
    Number(whole.replace(/,/g, '')) * 100 +
    (frac ? Number(frac.padEnd(2, '0')) : 0)
  );
}
