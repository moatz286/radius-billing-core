import type { OcrEngine } from './ocr-engine.js';
import { TESSERACT_PROFILE, prepareForOcr } from './ocr-engine.js';
import { parseReceiptOcr, type ParsedReceipt } from './receipt-parser.js';
import { parseStatementOcr, type ParsedStatement } from './statement-parser.js';

/**
 * Combines two readings of the same receipt.
 *
 * - The sparse reading leads: it keeps an Arabic screen's account numbers in the right order, where the
 *   block reading reverses their groups. The block reading fills what the sparse one missed (the status).
 * - Where both readings found a value and they DISAGREE about the money, the transaction number or the
 *   time, neither is trusted: the field is left unread and the receipt goes to a person. A guess here
 *   is how a wrong payment gets approved.
 */
export function mergeReceiptReadings(primary: ParsedReceipt, secondary: ParsedReceipt): ParsedReceipt {
  const issues = [...primary.issues];
  const merged: ParsedReceipt = { ...primary, issues };
  const agree = <K extends keyof ParsedReceipt>(key: K): boolean => primary[key] === null || secondary[key] === null || primary[key] === secondary[key];

  let conflict = false;
  for (const key of ['trxId', 'amountMinor', 'localDate', 'localTime'] as const) {
    if (!agree(key)) {
      (merged[key] as ParsedReceipt[typeof key]) = null;
      conflict = true;
    }
  }
  if (conflict) {
    merged.occurredAt = null;
    issues.push({ code: 'conflicting_reads', message: 'Two readings of the image disagree about the Trx. ID, amount or time.' });
  }

  // Fill gaps from the second reading.
  for (const key of ['trxId', 'amountMinor', 'localDate', 'localTime', 'fromAccount', 'toAccount', 'status'] as const) {
    if (merged[key] === null && secondary[key] !== null && !(conflict && ['trxId', 'amountMinor', 'localDate', 'localTime'].includes(key))) {
      (merged[key] as ParsedReceipt[typeof key]) = secondary[key];
    }
  }
  if (!conflict && merged.occurredAt === null) merged.occurredAt = secondary.occurredAt;

  // An issue about something now found no longer applies.
  const filled: Record<string, boolean> = {
    missing_trx_id: merged.trxId !== null,
    missing_amount: merged.amountMinor !== null,
    missing_date: merged.localDate !== null,
    missing_time: merged.localTime !== null,
    missing_accounts: merged.fromAccount !== null && merged.toAccount !== null,
  };
  merged.issues = issues.filter((i) => !filled[i.code]);
  return merged;
}

/** Reads a receipt screenshot: two readings, merged. Throws OcrError when the image cannot be read at all. */
export async function readReceipt(engine: OcrEngine, image: Buffer): Promise<ParsedReceipt> {
  const prepared = await prepareForOcr(image); // receipts are read at their own size
  const passes = (engine.profile ?? TESSERACT_PROFILE).receiptPasses;
  const readings = await Promise.all(passes.map(async (mode) => parseReceiptOcr(await engine.recognize(prepared, mode))));
  return readings.length === 1 ? readings[0] : mergeReceiptReadings(readings[0], readings[1]);
}

/** Reads a statement screenshot. The lines are only a proposal: an admin confirms them before they count. */
export async function readStatement(engine: OcrEngine, image: Buffer): Promise<ParsedStatement> {
  const scale = (engine.profile ?? TESSERACT_PROFILE).statementScale;
  return parseStatementOcr(await engine.recognize(await prepareForOcr(image, { scale }), 'block'));
}
