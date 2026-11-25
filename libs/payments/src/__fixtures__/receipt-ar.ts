import type { OcrLine } from '../ocr-common.js';

/**
 * Mirrored Arabic receipt as an English-only OCR model reads it: labels are
 * garbage, values survive. Invented values; no real data.
 */
const body: OcrLine[] = [
  { top: 330, text: '30000000001 EAPC Cy' },
  { top: 440, text: '1000 2000 3000 0002 wham yo' },
  { top: 495, text: '4000 5000 6000 0001 Pan) ere ore) |' },
  { top: 550, text: 'et: a] Jawoll pun]' },
  { top: 615, text: 'NYE P-ees)' },
  { top: 668, text: '50,000.00 Fv' },
];

/** Full-page pass: the date and time row came out as noise. */
export const receiptArFullPage: OcrLine[] = [
  ...body,
  { top: 383, text: 'Ase NOY HOS) Rr yore)' },
];

/** After the retry on a crop of the date row. */
export const receiptArWithDate: OcrLine[] = [
  ...body,
  { top: 383, text: '25-Nov-2026 18:33:59' },
];
