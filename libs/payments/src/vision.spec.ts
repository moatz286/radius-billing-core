import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { OcrError } from './ocr-engine.js';
import { readReceipt, readStatement } from './ocr-reader.js';
import { CloudVisionEngine, linesFromVision, tidy, type VisionResponse } from './vision-engine.js';

/** A word as Vision reports it: text and a box. All values here are invented. */
const word = (text: string, x: number, y: number, w = 8 * text.length, h = 20) => ({
  boundingBox: { vertices: [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }] },
  symbols: text.split('').map((c) => ({ text: c })),
});
const page = (...words: ReturnType<typeof word>[]): VisionResponse => ({
  fullTextAnnotation: { pages: [{ blocks: [{ paragraphs: [{ words }] }] }] },
});
const image = () => sharp({ create: { width: 200, height: 100, channels: 3, background: '#ddd' } }).jpeg().toBuffer();

describe('linesFromVision', () => {
  it('puts words at the same height on one line, in the order they are shown, left to right', () => {
    const lines = linesFromVision(page(word('Amount', 300, 100), word('20,000.00', 20, 102), word('Next', 20, 160)));
    // The value is on the left on a right-to-left screen: it is written first, as the screen shows it.
    expect(lines).toEqual([
      { top: 100, text: '20,000.00 Amount' },
      { top: 160, text: 'Next' },
    ]);
  });

  it('keeps separate lines apart however the words arrive', () => {
    const lines = linesFromVision(page(word('b2', 80, 200), word('a1', 20, 100), word('a2', 80, 101), word('b1', 20, 201)));
    expect(lines.map((l) => l.text)).toEqual(['a1 a2', 'b1 b2']);
  });

  it('is empty for an image with no text, and ignores boxes that are missing or words with no text', () => {
    expect(linesFromVision({})).toEqual([]);
    expect(linesFromVision(page({ boundingBox: { vertices: [] }, symbols: [{ text: 'x' }] }, word('', 0, 0)))).toEqual([]);
  });
});

describe('tidy', () => {
  it('rejoins a date, a time and an account that Vision split', () => {
    expect(tidy('+50,000 25 - Nov - 2026')).toBe('+50,000 25-Nov-2026');
    expect(tidy('Date & Time 25-Nov-2026 18 : 33 : 59')).toBe('Date & Time 25-Nov-2026 18:33:59');
    expect(tidy('From 1113 022339320001')).toBe('From 1113 0223 3932 0001');
    expect(tidy('0703033264180001')).toBe('0703 0332 6418 0001');
    expect(tidy('1113 0223 3932 0001')).toBe('1113 0223 3932 0001');
  });

  it('leaves other numbers alone: a Trx. ID has 11 digits, and an amount is not an account', () => {
    expect(tidy('Trx. ID 20335349582')).toBe('Trx. ID 20335349582');
    expect(tidy('Amount 20,000.00')).toBe('Amount 20,000.00');
    expect(tidy('1113 0223 3932 0001 77')).toBe('1113 0223 3932 0001 77'); // 18 digits: not an account
    expect(tidy('- 5,000 25-Nov-2026')).toBe('- 5,000 25-Nov-2026'); // a sign is not a date separator
  });
});

describe('CloudVisionEngine', () => {
  it('asks for one pass and no enlarging: Vision reads small text and Arabic on its own', () => {
    expect(new CloudVisionEngine({ annotate: async () => ({}) }).profile).toEqual({ receiptPasses: ['sparse'], statementScale: 1 });
  });

  it('turns an API error or a failed call into an OcrError the caller can recover from', async () => {
    const failing = new CloudVisionEngine({ annotate: async () => ({ error: { message: 'quota exceeded' } }) });
    await expect(failing.recognize(Buffer.alloc(1))).rejects.toThrow('Cloud Vision error: quota exceeded');
    const down = new CloudVisionEngine({ annotate: async () => { throw new Error('PERMISSION_DENIED'); } });
    await expect(down.recognize(Buffer.alloc(1))).rejects.toBeInstanceOf(OcrError);
  });

  it('reads a receipt with a single request', async () => {
    let calls = 0;
    const engine = new CloudVisionEngine({
      annotate: async () => {
        calls++;
        return page(
          word('Trx.', 20, 100), word('ID', 80, 100), word('30000000009', 200, 100),
          word('Date', 20, 160), word('&', 70, 160), word('Time', 90, 160), word('25', 200, 160), word('-', 224, 160), word('Nov', 236, 160), word('-', 270, 160), word('2026', 282, 160), word('18:43:30', 340, 160),
          word('Amount', 20, 220), word('95000.00', 200, 220),
          word('From', 20, 280), word('1000', 200, 280), word('20003000', 260, 280), word('0001', 360, 280),
          word('To', 20, 340), word('4000500060000001', 200, 340),
        );
      },
    });
    const r = await readReceipt(engine, await image());
    expect(calls).toBe(1);
    expect(r).toMatchObject({ trxId: '30000000009', amountMinor: 9_500_000, localDate: '2026-11-25', localTime: '18:43:30', fromAccount: '1000200030000001', toAccount: '4000500060000001' });
    expect(r.issues).toEqual([]);
  });

  it('reads a statement at the image’s own size', async () => {
    let received = 0;
    const engine = new CloudVisionEngine({
      annotate: async (img) => {
        received = (await sharp(img).metadata()).width ?? 0;
        return page(word('+50,000', 20, 100), word('25-Nov-2026', 400, 100), word('Funds', 20, 160), word('Transfer', 80, 160), word('MB', 160, 160), word('#30000000001,Transfe', 200, 160));
      },
    });
    const r = await readStatement(engine, await image());
    expect(received).toBe(200); // not enlarged
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatchObject({ postedOn: '2026-11-25', amountMinor: 5_000_000, kind: 'transfer', trxId: '30000000001' });
  });
});
