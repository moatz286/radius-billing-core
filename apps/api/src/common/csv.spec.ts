import { describe, expect, it } from 'vitest';
import { CSV_BOM, csvCell, csvRow } from './csv.js';

describe('csv', () => {
  it('leaves plain text and numbers alone, and empty for null', () => {
    expect(csvCell('ABC123')).toBe('ABC123');
    expect(csvCell(42)).toBe('42');
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
  });
  it('quotes commas, quotes and line breaks', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('two\nlines')).toBe('"two\nlines"');
  });
  it.each(['=1+1', '+SUM(A1)', '-2+3', '@cmd', '\tx', '\rx', '=HYPERLINK("http://evil","x")'])('makes %j safe from formulas', (v) => {
    expect(csvCell(v).replace(/^"/, '').startsWith("'")).toBe(true);
  });
  it('keeps Arabic text intact', () => {
    expect(csvCell('كشك الخرطوم')).toBe('كشك الخرطوم');
  });
  it('joins a row with CRLF and has a byte order mark to prepend', () => {
    expect(csvRow(['a', 'b,c', null])).toBe('a,"b,c",\r\n');
    expect(CSV_BOM).toBe('﻿');
  });
});
