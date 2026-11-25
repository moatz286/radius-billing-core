import type { OcrLine } from '../statement-parser.js';

/**
 * Hand-written OCR output for the English "View Statement" screen, shaped like
 * real Tesseract output (icon noise, truncated text, a card cut off at the top
 * and bottom). Trx. IDs and amounts are invented; no real data.
 */
export const statementEn: OcrLine[] = [
  { top: 440, text: 'Last 5 Trx Last 7 Days Last 30 Days Last 3 Month' },
  // Remains of a card whose date row is above the screenshot edge.
  { top: 497, text: '6) Charges - Funds Transfer - MB' },
  { top: 533, text: '#30000000009 , Transf' },
  { top: 647, text: '4 25-Nov-2026 - 95,000' },
  { top: 707, text: '6) Funds Transfer - MB #' },
  { top: 743, text: '30000000009,Transfe' },
  { top: 857, text: 'J 25-Nov-2026 + 50,000' },
  { top: 917, text: 'Funds Transfer - MB #' },
  { top: 953, text: '30000000001,Transfe' },
  { top: 1067, text: 'J 25-Nov-2026 + 150,000' },
  { top: 1127, text: 'S) Funds Transfer - MB #' },
  { top: 1163, text: '30000000002,Transfe' },
  { top: 1277, text: '4 25-Nov-2026 - 5,000' },
  { top: 1337, text: '6) Funds Transfer - MB #' },
  { top: 1373, text: '30000000003,Transfe' },
  { top: 1487, text: '4 25-Nov-2026 -10' },
  // Bottom card: description cut off, Trx. ID unreadable.
  { top: 1547, text: '6) Stamp Duty - Funds Transfer - MB' },
  { top: 1583, text: 'H#INNZEAMRENE Trancf' },
];
