import { Transform } from 'node:stream';

/**
 * Passes CSV text through unchanged and counts the records. A newline only
 * ends a record outside double quotes, so embedded newlines in a field do not
 * count. (An escaped quote is two quotes, which toggles twice: no net change.)
 * The header line counts as a record; the caller subtracts it.
 */
export function createCsvRowCounter(): { stream: Transform; records(): number } {
  let inQuotes = false;
  let records = 0;
  let sawData = false;
  let lastWasNewline = true;
  const stream = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      for (const byte of chunk) {
        if (byte === 0x22) inQuotes = !inQuotes;
        else if (byte === 0x0a && !inQuotes) records++;
        sawData = true;
        lastWasNewline = byte === 0x0a && !inQuotes;
      }
      cb(null, chunk);
    },
  });
  // A final record without a trailing newline still counts.
  return { stream, records: () => records + (sawData && !lastWasNewline ? 1 : 0) };
}
