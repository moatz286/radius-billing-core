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
