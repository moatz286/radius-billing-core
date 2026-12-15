import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { renderCardsPdf } from './card-pdf.js';
import { designConfigSchema } from './card-render.js';

const plan = { name: 'خطة', price: '1.00', validitySeconds: 86_400, dataMiB: 2048n, uptimeSeconds: null, downKbps: 1000, upKbps: 500 };
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const codes = (n: number) => Array.from({ length: n }, (_, i) => String(1_000_000_000 + i));

describe('cards as a PDF', () => {
  it('fills A4 pages: 12 small cards across, many pages for many cards', async () => {
    const config = designConfigSchema.parse({ columns: 12, cardWidthMm: 18, cardHeightMm: 10, gapMm: 1, codeFontPt: 12, backgroundImage: png, title: 'نت', fields: ['planName', 'price'] });
    const bytes = await renderCardsPdf({ layout: 'A4', config, plan, codes: codes(400), title: 'Cards' });
    expect(Buffer.from(bytes.slice(0, 5)).toString()).toBe('%PDF-');
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBeGreaterThan(1);
    expect(pdf.getPageCount()).toBeLessThan(6); // 12 across x ~25 rows is about 300 a page
  });
  it('makes a thermal roll one tall page and survives Arabic-only text and no cards', async () => {
    const config = designConfigSchema.parse({ title: 'شبكة', footer: 'شكرا' });
    const roll = await PDFDocument.load(await renderCardsPdf({ layout: 'T80', config, plan, codes: codes(5), title: 'x' }));
    expect(roll.getPageCount()).toBe(1);
    expect(roll.getPage(0).getWidth()).toBeCloseTo((80 * 72) / 25.4, 0);
    expect((await PDFDocument.load(await renderCardsPdf({ layout: 'A4', config, plan, codes: [], title: 'x' }))).getPageCount()).toBe(1);
  });
  it('draws a QR code on cards that are big enough', async () => {
    const config = designConfigSchema.parse({ showQr: true, cardWidthMm: 60, cardHeightMm: 35, columns: 3 });
    const withQr = await renderCardsPdf({ layout: 'A4', config, plan, codes: codes(3), title: 'x' });
    const without = await renderCardsPdf({ layout: 'A4', config: { ...config, showQr: false }, plan, codes: codes(3), title: 'x' });
    expect(withQr.length).toBeGreaterThan(without.length);
  });
  it('draws parts where the design placed them', async () => {
    const base = designConfigSchema.parse({ cardWidthMm: 60, cardHeightMm: 35, columns: 3, showQr: true });
    const placed = { ...base, positions: { code: { x: 20, y: 80 }, qr: { x: 85, y: 30 }, title: { x: 50, y: 10 } } };
    const a = await renderCardsPdf({ layout: 'A4', config: base, plan, codes: codes(2), title: 'x' });
    const b = await renderCardsPdf({ layout: 'A4', config: placed, plan, codes: codes(2), title: 'x' });
    expect(Buffer.from(b.slice(0, 5)).toString()).toBe('%PDF-');
    expect(Buffer.compare(Buffer.from(a), Buffer.from(b))).not.toBe(0);
  });
});
