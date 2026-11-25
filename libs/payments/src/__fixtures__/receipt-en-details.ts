import type { OcrLine } from '../ocr-common.js';

/** English "Transaction Details" screen. Values are invented; no real data. */
export const receiptEnDetails: OcrLine[] = [
  { top: 241, text: 'Back Transaction Details' },
  { top: 356, text: 'Trx. ID 30000000009' },
  { top: 435, text: 'Date & Time 25-Nov-2026 18:43:30' },
  { top: 514, text: 'Trx. type Other Account Fund Transfer' },
  { top: 593, text: 'Amount 95000.00' },
  { top: 672, text: 'From 1000 2000 3000 0001' },
  { top: 751, text: 'To 4000 5000 6000 0001' },
  { top: 830, text: 'Status Success' },
  { top: 909, text: 'To Account Title Test Person' },
  { top: 988, text: 'Comment N/A' },
  { top: 1411, text: 'Wrong Transfer Reminder' },
  { top: 1509, text: 'Share Print Download' },
  { top: 1574, text: '©2024 Bank of Khartoum | بنكك Account' },
];
