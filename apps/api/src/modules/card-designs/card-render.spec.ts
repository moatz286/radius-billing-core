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
