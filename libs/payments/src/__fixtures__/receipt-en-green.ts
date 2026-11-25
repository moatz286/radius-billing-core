import type { OcrLine } from '../ocr-common.js';

/** Green English "Funds Transfer" screen (no status row). Invented values. */
export const receiptEnGreen: OcrLine[] = [
  { top: 393, text: 'Funds Transfer' },
  { top: 519, text: 'Trx. ID 30000000009' },
  { top: 598, text: 'Date & Time 25-Nov-2026 18:43:31' },
  { top: 677, text: 'From Account 1000 2000 3000 0001' },
  { top: 756, text: 'To Account 4000 5000 6000 0001' },
  { top: 830, text: 'To Account Title Test Person' },
  { top: 933, text: 'Mobile Number N/A' },
  { top: 1012, text: 'Comment N/A' },
  { top: 1091, text: 'Amount 95,000.00' },
  { top: 1290, text: 'OK' },
  { top: 1553, text: 'Share Print Download' },
];
