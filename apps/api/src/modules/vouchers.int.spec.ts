import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

/** A tiny CSV reader for tests: handles quotes and CRLF. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\r' && text[i + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i++; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

describe.skipIf(!TEST_DB_URL)('voucher list names and CSV export', () => {
  let t: TestApp;
  let tenantA: { id: string };
  let tenantB: { id: string };
  let adminA: { token: string };
  let adminB: { token: string };
  let weekly: any;
  let daily: any;
  let kiosk: { id: string; token: string };

  beforeAll(async () => {
    t = await startTestApp('radius_api_vouchers_test');
    tenantA = await t.tenant('vx-a');
    tenantB = await t.tenant('vx-b');
    adminA = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantA.id });
    adminB = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantB.id });
    weekly = await t.plan(adminA.token, { code: 'WEEKLY', name: 'أسبوعي Weekly', price: '1500' });
    daily = await t.plan(adminA.token, { code: 'DAILY', name: '+SUM(1,1)', price: '300' });
    kiosk = await t.reseller({ tenantId: tenantA.id, name: '=HYPERLINK("http://evil.example","click")' });
  }, 180_000);
  afterAll(() => t?.close());

  const batch = (token: string, body: Record<string, unknown>) => t.call('POST', '/voucher-batches', { token, body: { quantity: 3, ...body } });
  const exportCsv = async (token: string | undefined, q = '') => {
    const res = await t.download(`/vouchers/export${q}`, { token });
    return { ...res, text: res.data.toString('utf8') };
  };
  // The export is limited per signed-in user (10 a minute), so each export here comes from its own admin.
  const admin = async () => (await t.user({ role: 'TENANT_ADMIN', tenantId: tenantA.id })).token;
  const rows = (text: string) => parseCsv(text.replace(/^﻿/, ''));

  describe('names on the list', () => {
    it('adds the plan code and name, and the reseller name, so no second lookup is needed', async () => {
      const stock = await batch(adminA.token, { planId: weekly.id });
      const assigned = await batch(adminA.token, { planId: daily.id, resellerId: kiosk.id });
      const list = (await t.call('GET', '/vouchers?limit=200', { token: adminA.token })).body.items;
      const free = list.find((v: any) => v.code === stock.body.codes[0]);
      const given = list.find((v: any) => v.code === assigned.body.codes[0]);
      expect(free).toMatchObject({ planId: weekly.id, planCode: 'WEEKLY', planName: 'أسبوعي Weekly', resellerId: null, resellerName: null });
      expect(given).toMatchObject({ planCode: 'DAILY', resellerId: kiosk.id, resellerName: '=HYPERLINK("http://evil.example","click")' });
    });
    it('is on a single voucher and on disable/enable too, and a reseller sees their own with names', async () => {
      const b = await batch(adminA.token, { planId: weekly.id, resellerId: kiosk.id });
      const code = b.body.codes[0];
      expect((await t.call('GET', `/vouchers/${code}`, { token: adminA.token })).body).toMatchObject({ planCode: 'WEEKLY', resellerName: expect.any(String) });
      expect((await t.call('POST', `/vouchers/${code}/disable`, { token: adminA.token })).body).toMatchObject({ status: 'DISABLED', planCode: 'WEEKLY' });
      expect((await t.call('POST', `/vouchers/${code}/enable`, { token: adminA.token })).body).toMatchObject({ planCode: 'WEEKLY' });
      expect((await t.call('GET', '/vouchers?limit=50', { token: kiosk.token })).body.items.every((v: any) => v.planCode && v.resellerName)).toBe(true);
    });
  });

  describe('export', () => {
    it('sends a CSV a spreadsheet opens correctly: BOM, UTF-8, a header, one row per voucher', async () => {
      const b = await batch(adminA.token, { planId: weekly.id, quantity: 4 });
      const res = await exportCsv(await admin(), `?batchId=${b.body.id}`);
      expect(res.status).toBe(200);
      expect(res.type).toBe('text/csv; charset=utf-8');
      expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="vouchers-\d{4}-\d{2}-\d{2}\.csv"$/);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect([...res.data.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // the byte order mark
      const r = rows(res.text);
      expect(r[0]).toEqual(['Code', 'Status', 'Plan code', 'Plan', 'Reseller', 'Batch', 'Sold at', 'Activated at', 'Expires at', 'Created at', 'Sessions', 'Online seconds', 'Downloaded bytes', 'Uploaded bytes', 'Data left bytes']);
      expect(r).toHaveLength(1 + 4);
      const byCode = (a: string, b: string) => a.localeCompare(b);
      expect(r.slice(1).map((x) => x[0]!).sort(byCode)).toEqual([...b.body.codes].sort(byCode));
      expect(r[1]).toEqual(expect.arrayContaining(['UNUSED', 'WEEKLY', 'أسبوعي Weekly', b.body.id]));
      expect(r.every((x) => x.length === 15)).toBe(true);
    });

    it('takes the same filters as the list and finds the same vouchers', async () => {
      const a = await batch(adminA.token, { planId: daily.id, resellerId: kiosk.id, prefix: '550055', quantity: 5 });
      await t.call('POST', `/vouchers/${a.body.codes[0]}/disable`, { token: adminA.token });
      for (const q of [`status=DISABLED`, `planId=${daily.id}`, `batchId=${a.body.id}`, `resellerId=${kiosk.id}`, `q=550055`, `status=UNUSED&q=550055&planId=${daily.id}`]) {
        const listed = (await t.call('GET', `/vouchers?limit=200&${q}`, { token: adminA.token })).body.items.map((v: any) => v.code).sort();
        const exported = rows((await exportCsv(await admin(), `?${q}`)).text).slice(1).map((x) => x[0]).sort();
        expect(exported, q).toEqual(listed);
        expect(exported.length, q).toBeGreaterThan(0);
      }
      expect(rows((await exportCsv(await admin(), '?status=DEPLETED')).text)).toHaveLength(1); // header only
    });

    it('writes Khartoum time', async () => {
      const b = await batch(adminA.token, { planId: weekly.id, quantity: 1 });
      await t.db.voucher.update({ where: { username: b.body.codes[0] }, data: { soldAt: new Date('2026-11-26T22:30:09Z'), activatedAt: new Date('2026-11-27T10:00:00Z') } });
      const r = rows((await exportCsv(await admin(), `?batchId=${b.body.id}`)).text)[1]!;
      expect(r[6]).toBe('2026-11-27 00:30:09'); // 22:30 UTC is 00:30 in Khartoum, the next day
      expect(r[7]).toBe('2026-11-27 12:00:00');
      expect(r[8]).toBe(''); // no expiry yet
    });

    it('cannot be used to run a formula: dangerous text is kept as text, and Arabic survives', async () => {
      const b = await batch(adminA.token, { planId: daily.id, resellerId: kiosk.id, quantity: 1 });
      const text = (await exportCsv(await admin(), `?batchId=${b.body.id}`)).text;
      const r = rows(text)[1]!;
      expect(r[3]).toBe("'+SUM(1,1)"); // the plan name
      expect(r[4]).toBe(`'=HYPERLINK("http://evil.example","click")`); // the reseller name
      // No cell begins with a formula character.
      expect(rows(text).flat().filter((c) => /^[=+\-@\t\r]/.test(c))).toEqual([]);
      const arabic = rows((await exportCsv(await admin(), '?planId=' + weekly.id + '&limit=1')).text)[1]!;
      expect(arabic[3]).toBe('أسبوعي Weekly');
    });

    it('sends every row of a large export, across database pages, with none repeated or lost', async () => {
      const big = await batch(adminA.token, { planId: weekly.id, quantity: 1100, prefix: '909' });
      const r = rows((await exportCsv(await admin(), `?batchId=${big.body.id}`)).text).slice(1);
      expect(r).toHaveLength(1100);
      expect(new Set(r.map((x) => x[0])).size).toBe(1100);
    }, 120_000);

    it('is for tenant admins only, and only of their own tenant', async () => {
      expect((await exportCsv(kiosk.token)).status).toBe(403);
      expect((await exportCsv(undefined)).status).toBe(401);
      const mine = await batch(adminA.token, { planId: weekly.id, quantity: 1 });
      const other = rows((await exportCsv(adminB.token)).text);
      expect(other).toHaveLength(1); // tenant B has none
      expect(JSON.stringify(other)).not.toContain(mine.body.codes[0]);
      expect((await exportCsv(adminB.token, `?batchId=${mine.body.id}`)).text.replace('﻿', '').split('\r\n').filter(Boolean)).toHaveLength(1);
      expect((await exportCsv(await admin(), '?status=NOPE')).status).toBe(400);
    });
  });
});
