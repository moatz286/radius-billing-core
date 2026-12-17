import type { OcrEngine, OcrLine } from '@app/payments';
import { statementAr } from '@app/payments/__fixtures__/statement-ar.js';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

const ACCOUNT = '4000 5000 6000 0001';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
let trxCounter = 0;
const trx = () => String(30_000_000_000 + ++trxCounter);

/** The English "Transaction Details" screen as an OCR engine would read it, dated a few seconds from now in Khartoum. */
function receiptLines(o: { trx: string; amount: string; to?: string; status?: string }): OcrLine[] {
  const k = new Date(Date.now() + 2 * 3_600_000 + 3000); // Khartoum is UTC+2
  const p = (n: number) => String(n).padStart(2, '0');
  return [
    { top: 241, text: 'Back Transaction Details' },
    { top: 356, text: `Trx. ID ${o.trx}` },
    { top: 435, text: `Date & Time ${p(k.getUTCDate())}-${MONTHS[k.getUTCMonth()]}-${k.getUTCFullYear()} ${p(k.getUTCHours())}:${p(k.getUTCMinutes())}:${p(k.getUTCSeconds())}` },
    { top: 593, text: `Amount ${o.amount}` },
    { top: 672, text: 'From 1000 2000 3000 0001' },
    { top: 751, text: `To ${o.to ?? ACCOUNT}` },
    { top: 830, text: `Status ${o.status ?? 'Success'}` },
  ];
}
const khartoumToday = () => new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 10);

let shade = 0;
/** A real, decodable image that is different each time (the same picture twice is refused). */
const png = () => sharp({ create: { width: 64, height: 64, channels: 3, background: { r: ++shade % 256, g: 80, b: 120 } } }).png().toBuffer();

describe.skipIf(!TEST_DB_URL)('reading receipts and statements', () => {
  let t: TestApp;
  let tenant: { id: string; slug: string };
  let admin: { token: string };
  let owner: { token: string };
  let plan: any;
  /** What the stand-in reader returns next. */
  let lines: OcrLine[] = [];
  let failWith: Error | null = null;

  const engine: OcrEngine = {
    async recognize() {
      if (failWith) throw failWith;
      return lines;
    },
  };

  beforeAll(async () => {
    t = await startTestApp('radius_api_ocr_test', { ocr: engine });
    tenant = await t.tenant('reader');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    owner = await t.user({ role: 'SUPER_ADMIN' });
    plan = await t.plan(admin.token, { code: 'BIG', price: '95000' });
    await t.call('PUT', '/payments/settings', { token: owner.token, body: { tenantId: tenant.id, toAccount: ACCOUNT, accountTitle: 'Reader ISP', autoSettleExactMatches: true } });
  }, 180_000);
  afterAll(() => t?.close());

  const start = async () => (await t.call('POST', `/portal/${tenant.slug}/purchases`, { body: { planId: plan.id } })).body;
  const upload = async (refId: string, trxId: string) =>
    t.call('POST', `/payments/${refId}/receipt?trxId=${trxId}`, { raw: { data: await png(), type: 'image/png' } });
  const credit = (trxId: string, amount = 95000) =>
    t.call('POST', '/payments/statement-lines', { token: owner.token, body: { tenantId: tenant.id, lines: [{ postedOn: khartoumToday(), amount, trxId, description: `Funds Transfer - MB #${trxId}` }] } });
  const status = async (refId: string) => (await t.call('GET', `/payments/${refId}/status`)).body;
  const receiptOf = (id: string) => t.db.paymentReceipt.findUniqueOrThrow({ where: { id } });

  describe('a receipt that is read', () => {
    it('keeps what the image says, and is checked against the payment', async () => {
      const ref = await start();
      const id = trx();
      lines = receiptLines({ trx: id, amount: '95000.00' });
      const up = await upload(ref.id, id);
      expect(up.body.status).toBe('AWAITING_REVIEW'); // no statement line yet
      const row = await receiptOf(up.body.receiptId);
      expect(row.parsed).toMatchObject({ trxId: id, amountMinor: 9_500_000, status: 'success', toAccount: ACCOUNT.replaceAll(' ', '') });
      const checks = Object.fromEntries((row.reviewNotes as any[]).map((c) => [c.code, c.result]));
      expect(checks).toMatchObject({ trx_matches_typed: 'pass', amount_exact: 'pass', to_account: 'pass', status_success: 'pass', statement_line: 'unverified' });
      const queue = (await t.call('GET', `/payments/receipts?tenantId=${tenant.id}`, { token: owner.token })).body.items.find((x: any) => x.id === up.body.receiptId);
      expect(queue.parsed.trxId).toBe(id);
      expect(queue.checks.length).toBeGreaterThan(0);
    });

    it('settles by itself once the bank statement confirms the same transfer, and delivers the voucher', async () => {
      const ref = await start();
      const id = trx();
      lines = receiptLines({ trx: id, amount: '95000.00' });
      expect((await upload(ref.id, id)).body.status).toBe('AWAITING_REVIEW');
      expect((await credit(id)).body).toEqual({ added: 1, duplicates: 0, settled: 1 });
      const s = await status(ref.id);
      expect(s.status).toBe('PAID');
      expect(s.voucher.code).toMatch(/^[A-Z0-9]+$/);
      expect(await t.db.auditLog.count({ where: { action: 'payment.settled', entityId: ref.id } })).toBe(1);
    });

    it('settles at once when the statement line was already there', async () => {
      const id = trx();
      await credit(id);
      const ref = await start();
      lines = receiptLines({ trx: id, amount: '95000.00' });
      expect((await upload(ref.id, id)).body.status).toBe('PAID');
    });

    it('does not settle when the receipt shows a different amount, whatever the statement says', async () => {
      const ref = await start();
      const id = trx();
      lines = receiptLines({ trx: id, amount: '90000.00' });
      const up = await upload(ref.id, id);
      expect((await credit(id)).body.settled).toBe(0);
      expect((await status(ref.id)).status).toBe('AWAITING_REVIEW');
      const checks = Object.fromEntries(((await receiptOf(up.body.receiptId)).reviewNotes as any[]).map((c) => [c.code, c.result]));
      expect(checks.amount_exact).toBe('fail');
    });

    it('does not settle when the money went to some other account', async () => {
      const ref = await start();
      const id = trx();
      lines = receiptLines({ trx: id, amount: '95000.00', to: '9999 8888 7777 0001' });
      await upload(ref.id, id);
      expect((await credit(id)).body.settled).toBe(0);
      expect((await status(ref.id)).status).toBe('AWAITING_REVIEW');
    });

    it('does not settle when the receipt’s Trx. ID is not the one the customer typed', async () => {
      const ref = await start();
      const typed = trx();
      lines = receiptLines({ trx: trx(), amount: '95000.00' });
      await upload(ref.id, typed);
      expect((await credit(typed)).body.settled).toBe(0);
    });

    it('does not settle by itself when the provider has not switched automatic settling on', async () => {
      await t.call('PUT', '/payments/settings', { token: owner.token, body: { tenantId: tenant.id, autoSettleExactMatches: false } });
      const ref = await start();
      const id = trx();
      lines = receiptLines({ trx: id, amount: '95000.00' });
      await upload(ref.id, id);
      expect((await credit(id)).body.settled).toBe(0);
      expect((await status(ref.id)).status).toBe('AWAITING_REVIEW');
      await t.call('PUT', '/payments/settings', { token: owner.token, body: { tenantId: tenant.id, autoSettleExactMatches: true } });
    });
  });

  describe('a receipt that cannot be read', () => {
    it('is still accepted and left for a person, with nothing believed', async () => {
      failWith = new Error('tesseract exploded');
      const ref = await start();
      const id = trx();
      const up = await upload(ref.id, id);
      failWith = null;
      expect(up.status).toBe(201);
      expect(up.body.status).toBe('AWAITING_REVIEW');
      expect(await receiptOf(up.body.receiptId)).toMatchObject({ parsed: { trxId: null, amountMinor: null, toAccount: null } });
      expect((await credit(id)).body.settled).toBe(0);
      expect((await t.call('POST', `/payments/receipts/${up.body.receiptId}/approve`, { token: owner.token })).body).toEqual({ outcome: 'settled' });
    });

    it('is left alone when the reading is garbage', async () => {
      lines = [{ top: 1, text: 'lorem ipsum' }];
      const ref = await start();
      const id = trx();
      const up = await upload(ref.id, id);
      expect(up.body.status).toBe('AWAITING_REVIEW');
      expect((await credit(id)).body.settled).toBe(0);
    });
  });

  describe('statement previews', () => {
    const preview = async (token = owner.token, data?: Buffer, type = 'image/png') =>
      t.call('POST', '/payments/statements/preview', { token, raw: { data: data ?? (await png()), type } });

    it('proposes lines from a screenshot, without storing anything', async () => {
      lines = statementAr;
      const before = await t.db.bankStatementLine.count();
      const res = await preview();
      expect(res.status).toBe(201);
      expect(res.body.lines.length).toBeGreaterThan(0);
      expect(res.body.lines[0]).toMatchObject({ postedOn: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), amount: expect.stringMatching(/^-?\d+\.\d{2}$/), kind: expect.stringMatching(/^(TRANSFER|FEE)$/) });
      expect(res.body.note).toContain('statement-lines');
      expect(await t.db.bankStatementLine.count()).toBe(before);
    });

    it('can be submitted as it is once the admin has checked it', async () => {
      lines = statementAr;
      const res = await preview();
      const credits = res.body.lines.filter((l: any) => Number(l.amount) > 0 && l.trxId);
      expect(credits.length).toBeGreaterThan(0);
      const submit = await t.call('POST', '/payments/statement-lines', { token: owner.token, body: { tenantId: tenant.id, lines: credits } });
      expect(submit.body.added).toBe(credits.length);
    });

    it('is for the platform owner only, and refuses a file that is not an image', async () => {
      const r = await t.reseller({ tenantId: tenant.id });
      expect((await preview(r.token)).status).toBe(403);
      expect((await preview(admin.token)).status).toBe(403); // a provider's own admin may not
      expect((await preview(owner.token, Buffer.from('MZ not an image'), 'image/png')).status).toBe(415);
    });
  });
});
