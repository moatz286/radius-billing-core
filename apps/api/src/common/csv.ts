/** A UTF-8 byte order mark: without it Excel reads Arabic text in a .csv as mojibake. */
export const CSV_BOM = '﻿';

/**
 * One CSV cell. Text that a spreadsheet would run as a formula (it starts with = + - @, a tab or a
 * carriage return) is prefixed with an apostrophe so it stays text, whatever a customer typed into a
 * field that ends up here. Cells holding commas, quotes or line breaks are quoted.
 */
export function csvCell(value: string | number | null | undefined): string {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const csvRow = (cells: (string | number | null | undefined)[]): string => `${cells.map(csvCell).join(',')}\r\n`;

/**
 * Reads CSV text into rows of cells. Accepts a byte order mark, CRLF or LF, quoted cells (with "" for a quote and line breaks
 * inside), and picks the separator from the first line: a comma, a semicolon (what Excel writes in many locales) or a tab.
 * Blank lines are skipped.
 */
export function parseCsv(input: string): string[][] {
  const text = input.startsWith(CSV_BOM) ? input.slice(1) : input;
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const count = (c: string) => firstLine.split(c).length - 1;
  const sep = [',', ';', '\t'].reduce((best, c) => (count(c) > count(best) ? c : best), ',');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const endCell = () => {
    row.push(cell);
    cell = '';
  };
  const endRow = () => {
    endCell();
    if (row.some((c) => c.trim() !== '')) rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === sep) endCell();
    else if (c === '\n') endRow();
    else if (c !== '\r') cell += c;
  }
  if (quoted) throw new Error('A quoted cell is never closed');
  if (cell !== '' || row.length > 0) endRow();
  return rows;
}
