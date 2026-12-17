import { describe, expect, it } from 'vitest';
import {
  creditCandidates,
  hashLine,
  ocrLinesFromTsv,
  parseStatementOcr,
} from './statement-parser.js';
import { normalizeDigits } from './ocr-common.js';
import { statementAr } from './__fixtures__/statement-ar.js';
import { statementEn } from './__fixtures__/statement-en.js';

const summary = (r: ReturnType<typeof parseStatementOcr>) =>
  r.lines.map((l) => [l.amountMinor, l.kind, l.trxId]);

describe('parseStatementOcr', () => {
  it('reads the English layout', () => {
    const r = parseStatementOcr(statementEn);
    expect(summary(r)).toEqual([
      [-9500000, 'transfer', '30000000009'],
      [5000000, 'transfer', '30000000001'],
      [15000000, 'transfer', '30000000002'],
      [-500000, 'transfer', '30000000003'],
      [-1000, 'fee', null], // cut off at the bottom edge
    ]);
    expect(r.lines.every((l) => l.postedOn === '2026-11-25')).toBe(true);
  });

  it('reads the mirrored Arabic layout', () => {
    const r = parseStatementOcr(statementAr);
    expect(summary(r)).toEqual([
      [5000000, 'transfer', '30000000001'],
      [15000000, 'transfer', '30000000002'],
      [-5000, 'fee', '30000000003'], // العمولة (commission)
      [-500000, 'transfer', '30000000003'],
      [-1000, 'fee', '30000000003'], // دمغة (stamp duty)
    ]);
  });

  it('gives the same credit candidates in both languages', () => {
    const en = creditCandidates(parseStatementOcr(statementEn).lines);
    const ar = creditCandidates(parseStatementOcr(statementAr).lines);
    const key = (ls: typeof en) => ls.map((l) => l.lineHash);
    expect(key(en)).toEqual(key(ar));
    expect(en.map((l) => l.trxId)).toEqual(['30000000001', '30000000002']);
  });

  it('never offers debits or fee lines as candidates', () => {
    const all = [statementEn, statementAr].flatMap(
      (f) => parseStatementOcr(f).lines,
    );
    for (const c of creditCandidates(all)) {
      expect(c.amountMinor).toBeGreaterThan(0);
      expect(c.kind).toBe('transfer');
    }
  });

  it('flags a cut-off card at the top that holds a Trx. ID', () => {
    const r = parseStatementOcr(statementEn);
    expect(r.issues.map((i) => i.code)).toContain('orphan_trx_id');
  });

  it('is independent of OCR line order', () => {
    const shuffled = [...statementEn].reverse();
    expect(parseStatementOcr(shuffled).lines).toEqual(
      parseStatementOcr(statementEn).lines,
    );
  });

  it('flags a credit whose Trx. ID is unreadable', () => {
    const r = parseStatementOcr([
      { top: 10, text: '+ 7,500 25-Nov-2026' },
      { top: 50, text: 'Funds Transfer - MB # 30000O00001,Tran' },
    ]);
    expect(r.issues.map((i) => i.code)).toEqual(['credit_without_trx_id']);
    expect(creditCandidates(r.lines)).toEqual([]);
  });

  it('flags a card whose amount cannot be read instead of guessing', () => {
    const r = parseStatementOcr([
      { top: 10, text: 'J 25-Nov-2026 5O,OOO' },
      { top: 50, text: 'Funds Transfer - MB # 30000000001' },
    ]);
    expect(r.lines).toEqual([]);
    expect(r.issues.map((i) => i.code)).toEqual(['unreadable_amount']);
  });

  it('parses decimals, Unicode minus and Arabic-Indic digits', () => {
    const r = parseStatementOcr([
      { top: 1, text: '+ 50,000.50 25-Nov-2026' },
      { top: 2, text: 'Funds Transfer #30000000001' },
      { top: 3, text: '− 95,000.00 26-Nov-2026' },
      { top: 4, text: 'Funds Transfer #30000000009' },
      { top: 5, text: '+ ٥٠٠ 27-Nov-2026' },
      { top: 6, text: 'Funds Transfer #٣٠٠٠٠٠٠٠٠٠٢' },
    ]);
    expect(r.lines.map((l) => [l.postedOn, l.amountMinor, l.trxId])).toEqual([
      ['2026-11-25', 5000050, '30000000001'],
      ['2026-11-26', -9500000, '30000000009'],
      ['2026-11-27', 50000, '30000000002'],
    ]);
  });

  it('ignores a number with the wrong length as a Trx. ID', () => {
    const r = parseStatementOcr([
      { top: 1, text: '+ 100 25-Nov-2026' },
      { top: 2, text: 'Funds Transfer #3000000000' },
    ]);
    expect(r.lines[0].trxId).toBeNull();
  });
});

describe('hashLine', () => {
  it('is stable and differs by amount, date or Trx. ID', () => {
    const base = hashLine('2026-11-25', 5000000, '30000000001');
    expect(hashLine('2026-11-25', 5000000, '30000000001')).toBe(base);
    expect(hashLine('2026-11-25', 5000001, '30000000001')).not.toBe(base);
    expect(hashLine('2026-11-26', 5000000, '30000000001')).not.toBe(base);
    expect(hashLine('2026-11-25', 5000000, '30000000002')).not.toBe(base);
  });

  it('dedupes a line seen in two overlapping screenshots', () => {
    const a = parseStatementOcr(statementEn).lines;
    const b = parseStatementOcr(statementEn.slice(5)).lines; // scrolled
    const unique = new Set([...a, ...b].map((l) => l.lineHash));
    expect(unique.size).toBe(a.length);
  });
});

describe('helpers', () => {
  it('normalizeDigits maps Arabic-Indic digits', () => {
    expect(normalizeDigits('٠١٢٣٤٥٦٧٨٩ ۰۹')).toBe('0123456789 09');
  });

  it('ocrLinesFromTsv groups words into lines', () => {
    const h = 'level\tblock_num\tpar_num\tline_num\ttop\ttext';
    const tsv = [
      h,
      '5\t1\t1\t1\t100\t+',
      '5\t1\t1\t1\t100\t50,000',
      '5\t1\t1\t2\t140\tTransfe,30000000001',
      '4\t1\t1\t2\t140\t',
    ].join('\n');
    expect(ocrLinesFromTsv(tsv)).toEqual([
      { top: 100, text: '+ 50,000' },
      { top: 140, text: 'Transfe,30000000001' },
    ]);
  });
});

describe('a misread zero amount', () => {
  it('is flagged for the admin instead of becoming a zero line', () => {
    const r = parseStatementOcr([
      { top: 100, text: '+ 0 25-Nov-2026' },
      { top: 140, text: 'Funds Transfer - MB #30000000001,Transfe' },
    ]);
    expect(r.lines).toEqual([]);
    expect(r.issues.map((i) => i.code)).toEqual(['unreadable_amount']);
    expect(r.issues[0].message).toContain('zero');
  });
});
