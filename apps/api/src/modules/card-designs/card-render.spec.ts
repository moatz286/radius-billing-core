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
