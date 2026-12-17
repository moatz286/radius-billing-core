import { describe, expect, it } from 'vitest';
import { CSV_BOM, csvCell, csvRow, parseCsv } from './csv.js';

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

describe('parseCsv', () => {
  it('reads plain rows, skipping blank lines and a byte order mark', () => {
    expect(parseCsv(`${CSV_BOM}a,b\r\n1,2\r\n\r\n3,4\n`)).toEqual([['a', 'b'], ['1', '2'], ['3', '4']]);
  });
  it('reads quoted cells with commas, quotes and line breaks', () => {
    expect(parseCsv('name,note\n"Ali, M","said ""hi""\nthere"\n')).toEqual([['name', 'note'], ['Ali, M', 'said "hi"\nthere']]);
  });
  it('takes a semicolon or a tab from the first line', () => {
    expect(parseCsv('a;b\n1;2')).toEqual([['a', 'b'], ['1', '2']]);
    expect(parseCsv('a\tb\n1\t2')).toEqual([['a', 'b'], ['1', '2']]);
  });
  it('keeps empty cells and a last row without a line break', () => {
    expect(parseCsv('a,b,c\n1,,3')).toEqual([['a', 'b', 'c'], ['1', '', '3']]);
  });
  it('refuses a quote that never closes', () => {
    expect(() => parseCsv('a,b\n"oops,2')).toThrow('never closed');
  });
});
