import { describe, expect, it } from 'vitest';
import { designConfigSchema, renderCards } from './card-render.js';

const plan = { name: 'P', price: '1.00', validitySeconds: 86_400, dataMiB: null, uptimeSeconds: null, downKbps: 1000, upKbps: 1000 };
const png = 'data:image/png;base64,iVBORw0KGgo=';

describe('card designs', () => {
  it('allows dense sheets: up to 12 columns of small cards', () => {
    const c = designConfigSchema.parse({ columns: 12, cardWidthMm: 18, cardHeightMm: 10 });
    expect(c.columns).toBe(12);
    expect(() => designConfigSchema.parse({ columns: 13 })).toThrow();
  });
  it('draws an uploaded picture behind every card', () => {
    const c = designConfigSchema.parse({ backgroundImage: png });
    const html = renderCards({ layout: 'A4', config: c, plan, codes: ['1234567890'], title: 't' });
    expect(html).toContain(`url("${png}")`);
  });
  it('refuses anything but a PNG, JPEG or WebP data address', () => {
    for (const bad of ['https://x.test/a.png', 'data:image/svg+xml;base64,AAAA', 'data:image/png;base64,AA");}</style><script>', 'javascript:alert(1)'])
      expect(() => designConfigSchema.parse({ backgroundImage: bad })).toThrow();
  });
});

describe('small cards', () => {
  it('shrink the code to fit the card width', () => {
    const config = designConfigSchema.parse({ cardWidthMm: 18, cardHeightMm: 10, codeFontPt: 16 });
    const html = renderCards({ layout: 'A4', config, plan: { name: 'x', price: '1', validitySeconds: 1, dataMiB: null, uptimeSeconds: null, downKbps: null, upKbps: null }, codes: ['1234567890'], title: 't' } as never);
    const pt = Number(/\.code \{[^}]*font-size: ([\d.]+)pt/.exec(html)![1]);
    expect(pt).toBeLessThan(8);
    expect(pt).toBeGreaterThan(4);
  });
});

describe('QR code on a card', () => {
  const p = { name: 'x', price: '1', validitySeconds: 1, dataMiB: null, uptimeSeconds: null, downKbps: null, upKbps: null };
  it('is drawn when asked and the card is big enough, and left out when too small to scan', () => {
    const big = renderCards({ layout: 'A4', config: designConfigSchema.parse({ showQr: true, cardWidthMm: 60, cardHeightMm: 35 }), plan: p, codes: ['1234567890'], title: 't' } as never);
    expect(big).toContain('<svg class="qr"');
    const small = renderCards({ layout: 'A4', config: designConfigSchema.parse({ showQr: true, cardWidthMm: 30, cardHeightMm: 12 }), plan: p, codes: ['1234567890'], title: 't' } as never);
    expect(small).not.toContain('<svg class="qr"');
    expect(renderCards({ layout: 'A4', config: designConfigSchema.parse({}), plan: p, codes: ['1'], title: 't' } as never)).not.toContain('<svg class="qr"');
  });
});

describe('parts placed by hand', () => {
  const p = { name: 'x', price: '1', validitySeconds: 1, dataMiB: null, uptimeSeconds: null, downKbps: null, upKbps: null };
  it('sit at their percentages on an A4 card, and are ignored on a roll', () => {
    const config = designConfigSchema.parse({ cardWidthMm: 60, cardHeightMm: 35, showQr: true, positions: { code: { x: 30, y: 70 }, qr: { x: 80, y: 25 } } });
    const html = renderCards({ layout: 'A4', config, plan: p, codes: ['1234567890'], title: 't' } as never);
    expect(html).toContain('<div class="code" style="position: absolute; right: auto; bottom: auto; left: 30%; top: 70%');
    expect(html).toContain('<svg class="qr" style="position: absolute; right: auto; bottom: auto; left: 80%; top: 25%');
    expect(renderCards({ layout: 'T80', config, plan: p, codes: ['1'], title: 't' } as never)).not.toContain('left: 30%');
  });
  it('refuses a position off the card', () => {
    expect(() => designConfigSchema.parse({ positions: { code: { x: 120, y: 5 } } })).toThrow();
  });
});

describe('QR code and text do not overlap', () => {
  const p = { name: 'x', price: '1', validitySeconds: 1, dataMiB: null, uptimeSeconds: null, downKbps: null, upKbps: null };
  it('keeps the text clear of the QR strip and shrinks the code to fit what is left', () => {
    const cfg = { cardWidthMm: 62, cardHeightMm: 38, codeFontPt: 16 };
    const withQr = renderCards({ layout: 'A4', config: designConfigSchema.parse({ ...cfg, showQr: true }), plan: p, codes: ['4829165037'], title: 't' } as never);
    const without = renderCards({ layout: 'A4', config: designConfigSchema.parse(cfg), plan: p, codes: ['4829165037'], title: 't' } as never);
    const pt = (h: string) => Number(/\.code \{[^}]*font-size: ([\d.]+)pt/.exec(h)![1]);
    expect(pt(withQr)).toBeLessThan(pt(without));
    expect(withQr).toMatch(/\.card \{[^}]*padding: 2\.5mm [12]\d(\.\d+)?mm 2\.5mm 2\.5mm/);
  });
});

describe('what fits on a small card', () => {
  const p = { name: 'Claude test 2GB', price: '1.00', validitySeconds: 86_400, dataMiB: null, uptimeSeconds: null, downKbps: null, upKbps: null };
  const html = (cfg: object) => renderCards({ layout: 'A4', config: designConfigSchema.parse(cfg), plan: p, codes: ['4829165037'], title: 't' } as never);
  it('keeps the code and drops the extra text on an 18 x 10 mm card', () => {
    const h = html({ cardWidthMm: 18, cardHeightMm: 10, title: 'Net', footer: 'Thanks' });
    expect(h).toContain('4829165037');
    expect(h).not.toContain('Claude test 2GB');
    expect(h).not.toContain('Thanks');
  });
  it('shows everything on a card with room', () => {
    const h = html({ cardWidthMm: 62, cardHeightMm: 38, title: 'Net', footer: 'Thanks' });
    for (const s of ['4829165037', 'Claude test 2GB', 'Thanks', 'Net', 'Code']) expect(h).toContain(s);
  });
  it('keeps a part the designer placed by hand even on a small card', () => {
    const h = html({ cardWidthMm: 18, cardHeightMm: 10, title: 'Net', positions: { title: { x: 50, y: 20 } } });
    expect(h).toContain('>Net<');
  });
});

describe('printing backgrounds', () => {
  it('asks the browser to print colours and pictures', () => {
    const h = renderCards({ layout: 'A4', config: designConfigSchema.parse({}), plan: { name: 'x', price: '1', validitySeconds: 1, dataMiB: null, uptimeSeconds: null, downKbps: null, upKbps: null }, codes: ['1234567890'], title: 't' } as never);
    expect(h).toContain('print-color-adjust: exact');
  });
});

describe('QR code that opens the portal', () => {
  const p = { name: 'x', price: '1', validitySeconds: 1, dataMiB: null, uptimeSeconds: null, downKbps: null, upKbps: null };
  const cfg = (o: object) => designConfigSchema.parse({ showQr: true, ...o });
  const qrPath = (h: string) => [...h.matchAll(/<svg class="qr"[^>]*><path d="([^"]*)"/g)].map((m) => m[1]);
  it('holds the same address on every card, not the card number', () => {
    const withUrl = qrPath(renderCards({ layout: 'A4', config: cfg({ cardWidthMm: 62, cardHeightMm: 38 }), plan: p, codes: ['1111111111', '2222222222'], title: 't', qrUrl: 'https://portal.example.com/portal/net' } as never));
    expect(withUrl).toHaveLength(2);
    expect(withUrl[0]).toBe(withUrl[1]);
    const byCode = qrPath(renderCards({ layout: 'A4', config: cfg({ cardWidthMm: 62, cardHeightMm: 38 }), plan: p, codes: ['1111111111', '2222222222'], title: 't' } as never));
    expect(byCode[0]).not.toBe(byCode[1]);
    expect(withUrl[0]).not.toBe(byCode[0]);
  });
  it('needs a bigger card than a number does, so it still scans', () => {
    const small = { cardWidthMm: 40, cardHeightMm: 22 }; // room for a 9.9 mm QR code: fine for a number, too small for an address
    expect(qrPath(renderCards({ layout: 'A4', config: cfg(small), plan: p, codes: ['1111111111'], title: 't' } as never))).toHaveLength(1);
    expect(qrPath(renderCards({ layout: 'A4', config: cfg(small), plan: p, codes: ['1111111111'], title: 't', qrUrl: 'https://portal.example.com/portal/net' } as never))).toHaveLength(0);
  });
});
