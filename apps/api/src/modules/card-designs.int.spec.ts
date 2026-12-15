import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('card print designs', () => {
  let t: TestApp;
  let tenant: { id: string };
  let admin: { token: string };
  let otherAdmin: { token: string };
  let r: { id: string; token: string };
  let plan: any;
  let n = 0;
  const key = () => `card-key-${++n}-${Date.now()}`;
  const design = async (body: Record<string, unknown>, token = admin.token) => t.call('POST', '/card-designs', { token, body });
  const sell = async (token: string, quantity = 3, layout?: string) =>
    (await t.call('POST', '/pos/sales', { token, headers: { 'idempotency-key': key() }, body: { planId: plan.id, quantity, ...(layout && { layout }) } })).body;
  const page = async (path: string, token = admin.token) => t.download(path, { token });

  beforeAll(async () => {
    t = await startTestApp('radius_api_carddesigns_test');
    tenant = await t.tenant('carddesigns');
    const other = await t.tenant('carddesigns-other');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    otherAdmin = await t.user({ role: 'TENANT_ADMIN', tenantId: other.id });
    r = await t.reseller({ tenantId: tenant.id, balance: '100000' });
    plan = await t.plan(admin.token, { code: 'CRD', name: 'Weekly <b>', price: '500', validitySeconds: 7 * 86_400, dataMiB: 5120 });
  }, 180_000);
  afterAll(() => t?.close());

  it('creates a design with defaults, validates it, and rejects a duplicate name', async () => {
    const res = await design({ name: 'Plain' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: 'Plain', layout: 'A4', isDefault: false, config: { columns: 3, cardWidthMm: 62, fields: ['planName', 'price', 'validity'], accentColor: '#0b5ed7' } });
    expect((await design({ name: 'Plain' })).status).toBe(409);
    for (const config of [{ columns: 13 }, { accentColor: 'red' }, { logoUrl: 'http://x.test/a.png' }, { fields: ['nope'] }, { cardWidthMm: 5 }]) {
      expect((await design({ name: `Bad${++n}`, config })).status).toBe(400);
    }
    expect((await design({ name: `BadLayout${++n}`, layout: 'A3' })).status).toBe(400);
  });

  it('keeps one default per provider, and edits and deletes', async () => {
    const a = (await design({ name: 'First', isDefault: true })).body;
    const b = (await design({ name: 'Second', isDefault: true })).body;
    let list = (await t.call('GET', '/card-designs', { token: admin.token })).body;
    expect(list.filter((d: any) => d.isDefault).map((d: any) => d.id)).toEqual([b.id]);
    expect(list[0].id).toBe(b.id); // the default comes first
    const up = await t.call('PATCH', `/card-designs/${a.id}`, { token: admin.token, body: { isDefault: true, config: { columns: 2, title: 'Net' } } });
    expect(up.body).toMatchObject({ isDefault: true, config: { columns: 2, title: 'Net' } });
    list = (await t.call('GET', '/card-designs', { token: admin.token })).body;
    expect(list.filter((d: any) => d.isDefault).map((d: any) => d.id)).toEqual([a.id]);
    expect((await t.call('DELETE', `/card-designs/${b.id}`, { token: admin.token })).body).toEqual({ deleted: true });
    expect((await t.call('GET', `/card-designs/${b.id}`, { token: admin.token })).status).toBe(404);
  });

  it('is the admin\'s to change, readable by sellers, and private to the provider', async () => {
    const d = (await design({ name: 'Private' })).body;
    expect((await t.call('GET', '/card-designs', { token: r.token })).body.map((x: any) => x.id)).toContain(d.id);
    expect((await t.call('POST', '/card-designs', { token: r.token, body: { name: 'Mine' } })).status).toBe(403);
    expect((await t.call('PATCH', `/card-designs/${d.id}`, { token: r.token, body: { name: 'x' } })).status).toBe(403);
    expect((await t.call('GET', '/card-designs', { token: otherAdmin.token })).body.map((x: any) => x.id)).not.toContain(d.id);
    expect((await t.call('GET', `/card-designs/${d.id}`, { token: otherAdmin.token })).status).toBe(404);
    expect((await t.call('PATCH', `/card-designs/${d.id}`, { token: otherAdmin.token, body: { name: 'x' } })).status).toBe(404);
    expect((await page(`/card-designs/${d.id}/preview`, otherAdmin.token)).status).toBe(404);
  });

  it('previews a design as a printable page', async () => {
    const d = (await design({ name: 'Preview me', config: { title: 'My <ISP>', footer: 'Thanks', currency: 'SDG', fields: ['planName', 'price', 'validity', 'data', 'speed'] } })).body;
    const res = await page(`/card-designs/${d.id}/preview`);
    expect(res.status).toBe(200);
    expect(res.type).toContain('text/html');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    const html = res.data.toString();
    expect(html).toContain('4829165037');
    expect(html).toContain('My &lt;ISP&gt;'); // escaped
    expect(html).not.toContain('<ISP>');
    expect(html).toContain('1000.00 SDG');
    expect(html).toContain('Valid 30 days');
    expect(html).toContain('10 GB');
    expect(html).toContain('4.1 Mbps / 1.02 Mbps');
    expect(html).toContain('repeat(3, 62mm)');
  });

  it('prints a batch: its codes, the plan\'s details, escaped, with the chosen design', async () => {
    const s = await sell(admin.token, 3);
    const d = (await design({ name: 'Batch design', config: { columns: 2, cardWidthMm: 80, accentColor: '#ff0000', fields: ['planName', 'price', 'data'] } })).body;
    const res = await page(`/batches/${s.batchId}/print?designId=${d.id}`);
    expect(res.status).toBe(200);
    const html = res.data.toString();
    for (const code of s.codes) expect(html).toContain(`>${code}<`);
    expect(html.match(/class="card"/g)).toHaveLength(3);
    expect(html).toContain('Weekly &lt;b&gt;');
    expect(html).not.toContain('Weekly <b>');
    expect(html).toContain('5 GB');
    expect(html).toContain('repeat(2, 80mm)');
    expect(html).toContain('#ff0000');
  });

  it('uses the provider\'s default design, else a plain one, and follows a thermal layout', async () => {
    await t.db.cardDesign.updateMany({ where: { tenantId: tenant.id }, data: { isDefault: false } }); // earlier tests left one
    const plain = await sell(admin.token, 1, 'T80');
    let html = (await page(`/batches/${plain.batchId}/print`)).data.toString();
    expect(html).toContain('size: 80mm auto'); // the batch's own layout
    await design({ name: 'The default', isDefault: true, layout: 'T58', config: { title: 'DEFAULT-TITLE' } });
    html = (await page(`/batches/${plain.batchId}/print`)).data.toString();
    expect(html).toContain('DEFAULT-TITLE');
    expect(html).toContain('size: 58mm auto'); // the design's layout wins
  });

  it('uses the design made for the batch\'s plan before the default, and prints a QR code when the design asks', async () => {
    await design({ name: 'Default for all', isDefault: true, config: { title: 'FOR-EVERYONE' } });
    await design({ name: 'Made for CRD', config: { title: 'FOR-CRD-ONLY', showQr: true, cardWidthMm: 60, cardHeightMm: 35, forPlanId: plan.id } });
    const s = await sell(admin.token, 1);
    const html = (await page(`/batches/${s.batchId}/print`)).data.toString();
    expect(html).toContain('FOR-CRD-ONLY');
    expect(html).not.toContain('FOR-EVERYONE');
    expect(html).toContain('<svg class="qr"');
  });

  it('prints only a batch the caller may see, and only with the provider\'s own design', async () => {
    const mine = await sell(r.token, 2);
    const theirs = await sell(admin.token, 1);
    const other = await t.reseller({ tenantId: tenant.id, balance: '100000' });
    expect((await page(`/batches/${mine.batchId}/print`, r.token)).status).toBe(200);
    expect((await page(`/batches/${mine.batchId}/print`, other.token)).status).toBe(404);
    expect((await page(`/batches/${theirs.batchId}/print`, r.token)).status).toBe(404);
    expect((await page(`/batches/${mine.batchId}/print`, otherAdmin.token)).status).toBe(404);
    const foreign = (await design({ name: 'Foreign' }, otherAdmin.token)).body;
    expect((await page(`/batches/${mine.batchId}/print?designId=${foreign.id}`)).status).toBe(404);
    expect((await page(`/batches/${mine.batchId}/print?designId=nope`)).status).toBe(400);
  });
});
