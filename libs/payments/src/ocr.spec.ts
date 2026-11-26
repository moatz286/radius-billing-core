import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { receiptArFullPage as receiptAr } from './__fixtures__/receipt-ar.js';
import { receiptEnDetails } from './__fixtures__/receipt-en-details.js';
import { statementAr } from './__fixtures__/statement-ar.js';
import type { OcrLine } from './ocr-common.js';
import { OcrError, TesseractEngine, prepareForOcr, spawnRunner, type OcrEngine, type OcrMode } from './ocr-engine.js';
import { mergeReceiptReadings, readReceipt, readStatement } from './ocr-reader.js';
import { parseReceiptOcr } from './receipt-parser.js';

/** A decodable image of the given width. */
const image = (width: number, height = 40) =>
  sharp({ create: { width, height, channels: 3, background: '#cccccc' } }).jpeg().toBuffer();

/** An engine that returns canned lines per mode, and remembers what image it was given. */
function fakeEngine(by: { sparse: OcrLine[]; block: OcrLine[] }) {
  const seen: { mode: OcrMode; width: number | undefined }[] = [];
  const engine: OcrEngine = {
    async recognize(img, mode) {
      seen.push({ mode, width: (await sharp(img).metadata()).width });
      return by[mode];
    },
  };
  return { engine, seen };
}

describe('prepareForOcr', () => {
  it('converts a receipt image without resizing or stretching it', async () => {
    const out = await prepareForOcr(await image(500));
    const meta = await sharp(out).metadata();
    expect(meta).toMatchObject({ format: 'png', width: 500 });
  });
  it('enlarges a statement image, in grayscale', async () => {
    const out = await prepareForOcr(await image(500), { scale: 3 });
    const meta = await sharp(out).metadata();
    expect(meta).toMatchObject({ format: 'png', width: 1500 });
    expect(meta.channels).toBe(1);
  });
  it('never makes an image wider than 3600 pixels', async () => {
    expect((await sharp(await prepareForOcr(await image(2000), { scale: 3 })).metadata()).width).toBe(3600);
  });
  it('refuses something that is not an image, with an error the caller can tell apart', async () => {
    await expect(prepareForOcr(Buffer.from('not an image at all'))).rejects.toBeInstanceOf(OcrError);
  });
});

describe('spawnRunner', () => {
  it('feeds the program its input and returns what it prints', async () => {
    const out = await spawnRunner('node', ['-e', 'process.stdin.pipe(process.stdout)'], Buffer.from('hello'), 5000);
    expect(out).toBe('hello');
  });
  it('kills a program that takes too long', async () => {
    await expect(spawnRunner('node', ['-e', 'setTimeout(() => {}, 10000)'], Buffer.alloc(0), 300)).rejects.toThrow('took longer');
  });
  it('reports a program that is not installed, and one that fails', async () => {
    await expect(spawnRunner('no-such-program-here', [], Buffer.alloc(0), 2000)).rejects.toThrow('could not start');
    await expect(spawnRunner('node', ['-e', 'console.error("bad"); process.exit(3)'], Buffer.alloc(0), 5000)).rejects.toThrow('exited with 3: bad');
  });
});

describe('TesseractEngine', () => {
  it('asks for the right page mode and languages, and reads the TSV it gets back', async () => {
    const calls: { command: string; args: string[] }[] = [];
    const tsv = ['level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext', '5\t1\t1\t1\t1\t1\t10\t100\t50\t20\t90\tHello'].join('\n');
    const engine = new TesseractEngine({ languages: 'eng', run: async (command, args) => (calls.push({ command, args }), tsv) });
    expect(await engine.recognize(Buffer.alloc(1), 'sparse')).toEqual([{ top: 100, text: 'Hello' }]);
    await engine.recognize(Buffer.alloc(1), 'block');
    expect(calls[0].args).toEqual(['stdin', 'stdout', '-l', 'eng', '--psm', '11', 'tsv']);
    expect(calls[1].args).toContain('4');
  });
});

describe('mergeReceiptReadings', () => {
  const read = (lines: OcrLine[]) => parseReceiptOcr(lines);

  it('keeps the first reading and fills in what only the second found', () => {
    const noStatus = receiptEnDetails.filter((l) => !l.text.startsWith('Status'));
    const merged = mergeReceiptReadings(read(noStatus), read(receiptEnDetails));
    expect(merged.status).toBe('success');
    expect(merged.trxId).toBe('30000000009');
    expect(merged.issues).toEqual([]);
  });

  it('prefers the first reading for the accounts: the second may have reversed an Arabic screen’s groups', () => {
    const reversed = receiptAr.map((l) => ({ ...l, text: l.text.replace(/(\d{4}) (\d{4}) (\d{4}) (\d{4})/, '$4 $3 $2 $1') }));
    const merged = mergeReceiptReadings(read(receiptAr), read(reversed));
    expect(merged.fromAccount).toBe(read(receiptAr).fromAccount);
    expect(merged.toAccount).toBe(read(receiptAr).toAccount);
  });

  it('trusts neither reading when they disagree about the amount, and says so', () => {
    const other = receiptEnDetails.map((l) => (l.text.startsWith('Amount') ? { ...l, text: 'Amount 95800.00' } : l));
    const merged = mergeReceiptReadings(read(receiptEnDetails), read(other));
    expect(merged.amountMinor).toBeNull();
    expect(merged.issues.map((i) => i.code)).toContain('conflicting_reads');
  });

  it('does the same for the Trx. ID and the time', () => {
    const trx = receiptEnDetails.map((l) => (l.text.startsWith('Trx. ID') ? { ...l, text: 'Trx. ID 30000000008' } : l));
    expect(mergeReceiptReadings(read(receiptEnDetails), read(trx)).trxId).toBeNull();
    const time = receiptEnDetails.map((l) => (l.text.startsWith('Date') ? { ...l, text: 'Date & Time 25-Nov-2026 18:43:31' } : l));
    const merged = mergeReceiptReadings(read(receiptEnDetails), read(time));
    expect(merged.localTime).toBeNull();
    expect(merged.occurredAt).toBeNull();
  });

  it('does not let a conflicting field be filled in again from the second reading', () => {
    const other = receiptEnDetails.map((l) => (l.text.startsWith('Amount') ? { ...l, text: 'Amount 1.00' } : l));
    expect(mergeReceiptReadings(read(receiptEnDetails), read(other)).amountMinor).toBeNull();
  });

  it('is unchanged when both readings agree', () => {
    expect(mergeReceiptReadings(read(receiptEnDetails), read(receiptEnDetails))).toEqual(read(receiptEnDetails));
  });
});

describe('readReceipt and readStatement', () => {
  it('reads a receipt with two passes at the image’s own size', async () => {
    const { engine, seen } = fakeEngine({ sparse: receiptEnDetails, block: receiptEnDetails });
    const r = await readReceipt(engine, await image(600));
    expect(r).toMatchObject({ trxId: '30000000009', amountMinor: 9500000, status: 'success' });
    expect(seen.map((s) => s.mode).sort((a, b) => a.localeCompare(b))).toEqual(['block', 'sparse']);
    expect(seen.every((s) => s.width === 600)).toBe(true);
  });

  it('reads a statement with one pass at three times the size', async () => {
    const { engine, seen } = fakeEngine({ sparse: [], block: statementAr });
    const r = await readStatement(engine, await image(600));
    expect(r.lines.length).toBeGreaterThan(0);
    expect(seen).toEqual([{ mode: 'block', width: 1800 }]);
  });

  it('lets a bad image fail loudly, so the caller can fall back to a person', async () => {
    const { engine } = fakeEngine({ sparse: [], block: [] });
    await expect(readReceipt(engine, Buffer.from('junk'))).rejects.toBeInstanceOf(OcrError);
  });
});
