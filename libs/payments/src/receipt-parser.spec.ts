import { describe, expect, it } from 'vitest';
import { parseReceiptOcr } from './receipt-parser.js';
import { receiptArFullPage, receiptArWithDate } from './__fixtures__/receipt-ar.js';
import { receiptEnDetails } from './__fixtures__/receipt-en-details.js';
import { receiptEnGreen } from './__fixtures__/receipt-en-green.js';
import { parseStatementOcr, creditCandidates } from './statement-parser.js';
import { statementAr } from './__fixtures__/statement-ar.js';

describe('parseReceiptOcr', () => {
  it('reads the English Transaction Details screen', () => {
    const r = parseReceiptOcr(receiptEnDetails);
    expect(r).toMatchObject({
      trxId: '30000000009',
      amountMinor: 9500000,
      localDate: '2026-11-25',
      localTime: '18:43:30',
      occurredAt: '2026-11-25T16:43:30.000Z', // Khartoum is UTC+2
      fromAccount: '1000200030000001',
      toAccount: '4000500060000001',
      status: 'success',
    });
    expect(r.issues).toEqual([]);
  });

  it('reads the green English screen, which has no status', () => {
    const r = parseReceiptOcr(receiptEnGreen);
    expect(r).toMatchObject({
      trxId: '30000000009',
      amountMinor: 9500000,
      occurredAt: '2026-11-25T16:43:31.000Z',
      toAccount: '4000500060000001',
      status: null,
    });
    expect(r.issues).toEqual([]);
  });

  it('reads the mirrored Arabic screen once the date row is recovered', () => {
    const r = parseReceiptOcr(receiptArWithDate);
    expect(r).toMatchObject({
      trxId: '30000000001',
      amountMinor: 5000000,
      localDate: '2026-11-25',
      localTime: '18:33:59',
      occurredAt: '2026-11-25T16:33:59.000Z',
      fromAccount: '1000200030000002',
      toAccount: '4000500060000001',
      status: null,
    });
    expect(r.issues).toEqual([]);
  });

  it('reports the missing date row instead of guessing it', () => {
    const r = parseReceiptOcr(receiptArFullPage);
    expect(r.trxId).toBe('30000000001');
    expect(r.amountMinor).toBe(5000000);
    expect(r.occurredAt).toBeNull();
    expect(r.issues.map((i) => i.code)).toEqual(['missing_date']);
  });

  it('reports a date without a time', () => {
    const r = parseReceiptOcr([
      ...receiptEnGreen.filter((l) => !l.text.startsWith('Date')),
      { top: 600, text: 'Date & Time 25-Nov-2026' },
    ]);
    expect(r.localDate).toBe('2026-11-25');
    expect(r.occurredAt).toBeNull();
    expect(r.issues.map((i) => i.code)).toEqual(['missing_time']);
  });

  it('ignores negative and signed values such as -1000', () => {
    const r = parseReceiptOcr([
      ...receiptEnDetails,
      { top: 1000, text: 'Balance -1000' },
      { top: 1001, text: 'Fee - 10.00' },
      { top: 1002, text: 'Fee − 5,000.50' },
    ]);
    expect(r.amountMinor).toBe(9500000);
    expect(r.issues).toEqual([]);
  });

  it('has no amount when the only decimal number is negative', () => {
    const r = parseReceiptOcr([
      { top: 1, text: 'Trx. ID 30000000009' },
      { top: 2, text: 'Amount -95,000.00' },
    ]);
    expect(r.amountMinor).toBeNull();
    expect(r.issues.map((i) => i.code)).toContain('missing_amount');
  });

  it('accepts 95,000.00 and 95000.00 as the same amount', () => {
    const a = parseReceiptOcr([{ top: 1, text: 'Amount 95,000.00' }]);
    const b = parseReceiptOcr([{ top: 1, text: 'Amount 95000.00' }]);
    expect(a.amountMinor).toBe(9500000);
    expect(b.amountMinor).toBe(9500000);
  });

  it('refuses to pick between two different amounts or Trx. IDs', () => {
    const r = parseReceiptOcr([
      { top: 1, text: 'Trx. ID 30000000001' },
      { top: 2, text: 'Ref 30000000002' },
      { top: 3, text: 'Amount 100.00' },
      { top: 4, text: 'Amount 200.00' },
    ]);
    expect(r.trxId).toBeNull();
    expect(r.amountMinor).toBeNull();
    expect(r.issues.map((i) => i.code)).toEqual(
      expect.arrayContaining(['ambiguous_trx_id', 'ambiguous_amount']),
    );
  });

  it('does not take an account number for a Trx. ID', () => {
    const r = parseReceiptOcr([
      { top: 1, text: 'From 1000 2000 3000 0001' },
      { top: 2, text: 'To 4000 5000 6000 0001' },
    ]);
    expect(r.trxId).toBeNull();
    expect(r.issues.map((i) => i.code)).toContain('missing_trx_id');
  });

  it('is independent of OCR line order', () => {
    expect(parseReceiptOcr([...receiptEnDetails].reverse())).toEqual(
      parseReceiptOcr(receiptEnDetails),
    );
  });

  it('pairs an Arabic receipt with its Arabic statement credit line', () => {
    const receipt = parseReceiptOcr(receiptArWithDate);
    const credit = creditCandidates(parseStatementOcr(statementAr).lines).find(
      (l) => l.trxId === receipt.trxId,
    );
    expect(credit?.amountMinor).toBe(receipt.amountMinor);
    expect(credit?.postedOn).toBe(receipt.localDate);
  });
});
