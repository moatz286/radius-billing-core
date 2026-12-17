import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

const u16 = (n: number) => Buffer.from([n >> 8, n & 0xff]);
const seg = (marker: number, payload: Buffer) => Buffer.concat([Buffer.from([0xff, marker]), u16(payload.length + 2), payload]);
let imageCounter = 0;
/** A tiny JPEG-shaped file with location metadata. Each call is a different picture. */
const jpeg = (size = 0) =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, Buffer.from('JFIF\0')),
    seg(0xe1, Buffer.from('Exif\0\0GPS-SECRET-LOCATION')),
    seg(0xda, Buffer.from([0, 1, 2])),
    Buffer.from(`PIXELS-${++imageCounter}`),
    Buffer.alloc(size, 7),
    Buffer.from([0xff, 0xd9]),
  ]);

const ACCOUNT = '1000 2000 3000 0001';
let trxCounter = 0;
const trx = () => String(20_000_000_000 + ++trxCounter);

describe.skipIf(!TEST_DB_URL)('payments: portal purchases, receipts, review, top-ups', () => {
  let t: TestApp;
  let tenant: { id: string; slug: string };
  let other: { id: string; slug: string };
  let admin: { token: string };
  let owner: { token: string };
  let otherAdmin: { token: string };
  let plan: any;

  beforeAll(async () => {
    t = await startTestApp('radius_api_payments_test');
    tenant = await t.tenant('shop');
    other = await t.tenant('rival');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    owner = await t.user({ role: 'SUPER_ADMIN' });
    otherAdmin = await t.user({ role: 'TENANT_ADMIN', tenantId: other.id });
    plan = await t.plan(admin.token, { code: 'WEEK', price: '1500', validitySeconds: 7 * 86_400 });
    await t.call('PUT', '/payments/settings', { token: owner.token, body: { tenantId: tenant.id, toAccount: ACCOUNT, accountTitle: 'Shop Internet', referenceTtlMinutes: 60 } });
  }, 180_000);
  afterAll(() => t?.close());

  const start = (body: Record<string, unknown> = {}) => t.call('POST', `/portal/${tenant.slug}/purchases`, { body: { planId: plan.id, ...body } });
  const upload = (refId: string, trxId: string | undefined, data: Buffer, type = 'image/jpeg') =>
    t.call('POST', `/payments/${refId}/receipt${trxId === undefined ? '' : `?trxId=${trxId}`}`, { raw: { data, type } });

  describe('settings', () => {
    it('reads and updates, keeping what was not touched', async () => {
      expect((await t.call('GET', '/payments/settings', { token: admin.token })).body).toEqual({ toAccount: ACCOUNT, accountTitle: 'Shop Internet', autoSettleExactMatches: false, referenceTtlMinutes: 60 });
      const res = await t.call('PUT', '/payments/settings', { token: owner.token, body: { tenantId: tenant.id, autoSettleExactMatches: true } });
      expect(res.body).toMatchObject({ toAccount: ACCOUNT, autoSettleExactMatches: true });
      await t.call('PUT', '/payments/settings', { token: owner.token, body: { tenantId: tenant.id, autoSettleExactMatches: false } });
    });
    it('validates, and is admin-only and per tenant', async () => {
      expect((await t.call('PUT', '/payments/settings', { token: owner.token, body: { tenantId: tenant.id, toAccount: 'abc' } })).status).toBe(400);
      expect((await t.call('PUT', '/payments/settings', { token: owner.token, body: { tenantId: tenant.id,} })).status).toBe(400);
      const r = await t.reseller({ tenantId: tenant.id });
      expect((await t.call('PUT', '/payments/settings', { token: r.token, body: { tenantId: tenant.id, autoSettleExactMatches: true } })).status).toBe(403);
      expect((await t.call('GET', '/payments/settings', { token: otherAdmin.token })).body.toAccount).toBe('');
    });
  });

  describe('the portal, before paying', () => {
    it('shows the provider, its plans and where to pay, without signing in', async () => {
      const res = await t.call('GET', `/portal/${tenant.slug}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ name: 'Tenant shop', acceptingPayments: true, payTo: { account: ACCOUNT, title: 'Shop Internet' } });
      expect(res.body.plans.map((p: any) => p.code)).toContain('WEEK');
      expect(JSON.stringify(res.body)).not.toMatch(/radiusGroup|tenantId.*secret/);
    });
    it('says a provider with no account is not accepting payments, and 404s an unknown one', async () => {
      expect((await t.call('GET', `/portal/${other.slug}`)).body).toMatchObject({ acceptingPayments: false, payTo: null });
      expect((await t.call('GET', '/portal/nobody-here')).status).toBe(404);
    });
  });

  describe('starting a purchase', () => {
    it('creates a payment reference for the exact price, expiring in an hour', async () => {
      const res = await start({ mac: 'AA:BB:CC:DD:EE:FF' });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ amount: '1500.00', kind: 'ONLINE_SALE', status: 'OPEN', payTo: { account: ACCOUNT }, plan: { code: 'WEEK' } });
      expect(res.body.code).toMatch(/^[A-Z0-9]{6}$/);
      expect(Date.parse(res.body.expiresAt) - Date.now()).toBeGreaterThan(55 * 60_000);
      const ledger = await t.db.transaction.findFirstOrThrow({ where: { paymentRef: undefined, type: 'ONLINE_SALE', status: 'PENDING' }, orderBy: { createdAt: 'desc' } }).catch(() => null);
      expect(ledger).not.toBeNull();
    });
    it('refuses another tenant’s plan, an inactive plan, an unknown provider and a provider with no account', async () => {
      const foreign = await t.plan(otherAdmin.token, { code: 'THEIRS' });
      expect((await start({ planId: foreign.id })).status).toBe(404);
      const off = await t.plan(admin.token, { code: 'DEAD' });
      await t.call('PATCH', `/plans/${off.id}`, { token: admin.token, body: { isActive: false } });
      expect((await start({ planId: off.id })).status).toBe(404);
      expect((await t.call('POST', '/portal/ghost/purchases', { body: { planId: plan.id } })).status).toBe(404);
      expect((await t.call('POST', `/portal/${other.slug}/purchases`, { body: { planId: foreign.id } })).status).toBe(409);
    });
  });

  describe('uploading a receipt', () => {
    it('stores it without its metadata and puts the payment in the review queue', async () => {
      const ref = (await start()).body;
      const res = await upload(ref.id, trx(), jpeg());
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('AWAITING_REVIEW');
      const row = await t.db.paymentReceipt.findFirstOrThrow({ where: { id: res.body.receiptId } });
      expect(row).toMatchObject({ mimeType: 'image/jpeg', decision: 'PENDING', referenceId: ref.id });
      const stored = await t.download(`/payments/receipts/${row.id}/image`, { token: owner.token });
      expect(stored.status).toBe(200);
      expect(stored.type).toContain('image/jpeg');
      expect(stored.data.includes(Buffer.from('PIXELS-'))).toBe(true);
      expect(stored.data.includes(Buffer.from('GPS-SECRET-LOCATION'))).toBe(false);
      expect((await t.call('GET', `/payments/${ref.id}/status`)).body.status).toBe('AWAITING_REVIEW');
    });

    it('takes only one receipt at a time', async () => {
      const ref = (await start()).body;
      expect((await upload(ref.id, trx(), jpeg())).status).toBe(201);
      const second = await upload(ref.id, trx(), jpeg());
      expect(second.status).toBe(409);
      expect(second.body).toMatchObject({ code: 'RECEIPT_ALREADY_PENDING', statusCode: 409 });
    });

    it('rejects what is not a receipt image', async () => {
      const ref = (await start()).body;
      expect((await upload(ref.id, trx(), Buffer.from('<html>not an image</html>'), 'image/jpeg')).status).toBe(415);
      expect((await upload(ref.id, trx(), jpeg(5 * 1024 * 1024))).status).toBe(413);
      expect((await upload(ref.id, trx(), Buffer.alloc(0), 'image/jpeg')).status).toBe(400);
      expect((await t.call('POST', `/payments/${ref.id}/receipt?trxId=${trx()}`, { body: { not: 'an image' } })).status).toBe(400);
    });

    it('needs a valid 11-digit Trx. ID, and accepts Arabic digits', async () => {
      const ref = (await start()).body;
      expect((await upload(ref.id, undefined, jpeg())).status).toBe(400);
      expect((await upload(ref.id, '123', jpeg())).status).toBe(400);
      expect((await upload(ref.id, 'abcdefghijk', jpeg())).status).toBe(400);
      const arabic = (await upload(ref.id, '٢٠٥٤٠٦٦٢٨٨٧', jpeg())).body;
      expect((await t.db.paymentReceipt.findUniqueOrThrow({ where: { id: arabic.receiptId } })).claimedTrxId).toBe('20540662887');
    });

    it('refuses a Trx. ID or an image that already backs another payment', async () => {
      const a = (await start()).body;
      const b = (await start()).body;
      const sameTrx = trx();
      const picture = jpeg();
      expect((await upload(a.id, sameTrx, picture)).status).toBe(201);
      const dupTrx = await upload(b.id, sameTrx, jpeg()); // same Trx. ID
      expect(dupTrx.status).toBe(409);
      expect(dupTrx.body.code).toBe('RECEIPT_DUPLICATE_TRX');
      const dupImage = await upload(b.id, trx(), picture); // same picture
      expect(dupImage.status).toBe(409);
      expect(dupImage.body.code).toBe('RECEIPT_DUPLICATE_TRX');
      expect((await t.call('GET', `/payments/${b.id}/status`)).body.status).toBe('OPEN'); // b is still payable
    });

    it('404s an unknown payment and 410s an expired one', async () => {
      expect((await upload('00000000-0000-4000-8000-000000000000', trx(), jpeg())).status).toBe(404);
      const ref = (await start()).body;
      await t.db.paymentReference.update({ where: { id: ref.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const gone = await upload(ref.id, trx(), jpeg());
      expect(gone.status).toBe(410);
      expect(gone.body.code).toBe('PAYMENT_EXPIRED');
      expect((await t.call('GET', `/payments/${ref.id}/status`)).body.status).toBe('EXPIRED');
    });

    it('stops after five receipts for one payment', async () => {
      const ref = (await start()).body;
      for (let i = 0; i < 5; i++) {
        const r = await upload(ref.id, trx(), jpeg());
        expect(r.status).toBe(201);
        await t.call('POST', `/payments/receipts/${r.body.receiptId}/reject`, { token: owner.token, body: { reason: 'Unreadable photo' } });
      }
      const sixth = await upload(ref.id, trx(), jpeg());
      expect(sixth.status).toBe(409);
      expect(sixth.body.code).toBe('RECEIPT_TOO_MANY');
    });
  });

  describe('the review queue', () => {
    it('lists waiting receipts oldest first, per tenant, with a link to the image', async () => {
      const ref = (await start()).body;
      const r = (await upload(ref.id, trx(), jpeg())).body;
      const list = await t.call('GET', `/payments/receipts?tenantId=${tenant.id}`, { token: owner.token });
      const item = list.body.items.find((x: any) => x.id === r.receiptId);
      expect(item).toMatchObject({ decision: 'PENDING', imageUrl: `/payments/receipts/${r.receiptId}/image`, reference: { id: ref.id, amount: '1500.00', kind: 'ONLINE_SALE', status: 'AWAITING_REVIEW' } });
      const times = list.body.items.map((x: any) => Date.parse(x.uploadedAt));
      expect(times).toEqual([...times].sort((a: number, b: number) => a - b));
      expect((await t.call('GET', `/payments/receipts?tenantId=${other.id}`, { token: owner.token })).body.items).toHaveLength(0);
    });

    it('says what is being bought and from which device, on every item', async () => {
      const ref = (await start({ mac: 'AA:BB:CC:DD:EE:77' })).body;
      const r = (await upload(ref.id, trx(), jpeg())).body;
      const item = (await t.call('GET', `/payments/receipts?tenantId=${tenant.id}`, { token: owner.token })).body.items.find((x: any) => x.id === r.receiptId);
      expect(item).toMatchObject({ plan: { id: plan.id, code: 'WEEK', name: plan.name }, customerMac: 'AA:BB:CC:DD:EE:77', reviewedAt: null });
      const noMac = (await upload((await start()).body.id, trx(), jpeg())).body;
      expect((await t.call('GET', `/payments/receipts?tenantId=${tenant.id}`, { token: owner.token })).body.items.find((x: any) => x.id === noMac.receiptId).customerMac).toBeNull();
    });

    it('looks back over every decision, newest first, and filters by Trx. ID and by Khartoum day', async () => {
      const wanted = trx();
      const a = (await upload((await start()).body.id, wanted, jpeg())).body;
      const b = (await upload((await start()).body.id, trx(), jpeg())).body;
      await t.call('POST', `/payments/receipts/${a.receiptId}/approve`, { token: owner.token });
      await t.call('POST', `/payments/receipts/${b.receiptId}/reject`, { token: owner.token, body: { reason: 'Wrong amount' } });
      const ids = async (q: string, token = owner.token) => (await t.call('GET', `/payments/receipts?limit=200${q}&tenantId=${tenant.id}`, { token })).body.items.map((x: any) => x.id);

      const all = await ids('&decision=ALL');
      expect(all).toEqual(expect.arrayContaining([a.receiptId, b.receiptId]));
      const times = (await t.call('GET', `/payments/receipts?decision=ALL&limit=200&tenantId=${tenant.id}`, { token: owner.token })).body.items.map((x: any) => Date.parse(x.uploadedAt));
      expect(times).toEqual([...times].sort((x: number, y: number) => y - x)); // history is newest first
      expect(await ids('&decision=APPROVED')).toContain(a.receiptId);
      expect(await ids('&decision=APPROVED')).not.toContain(b.receiptId);
      expect(await ids('&decision=REJECTED')).toContain(b.receiptId);
      const decided = (await t.call('GET', `/payments/receipts?decision=ALL&limit=200&tenantId=${tenant.id}`, { token: owner.token })).body.items.find((x: any) => x.id === a.receiptId);
      expect(decided).toMatchObject({ decision: 'APPROVED', reviewedAt: expect.any(String) });

      expect(await ids(`&decision=ALL&trxId=${wanted}`)).toEqual([a.receiptId]);
      expect(await ids(`&decision=ALL&trxId=${wanted.replace(/\d/g, (d) => '٠١٢٣٤٥٦٧٨٩'[Number(d)]!)}`)).toEqual([a.receiptId]); // Arabic-Indic digits
      expect(await ids('&decision=ALL&trxId=12345678901')).toEqual([]);
      expect((await t.call('GET', `/payments/receipts?trxId=abc&tenantId=${tenant.id}`, { token: owner.token })).status).toBe(400);

      // Uploaded now: today in Khartoum is in range, a day well before is not.
      const today = new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 10);
      expect(await ids(`&decision=ALL&from=${today}&to=${today}`)).toEqual(expect.arrayContaining([a.receiptId, b.receiptId]));
      expect(await ids('&decision=ALL&from=2020-01-01&to=2020-01-02')).toEqual([]);
      expect(await ids(`&decision=ALL&from=${today}`)).toContain(a.receiptId);
      expect((await t.call('GET', `/payments/receipts?from=2026-11-27&to=2026-11-26&tenantId=${tenant.id}`, { token: owner.token })).status).toBe(400);
      expect((await t.call('GET', `/payments/receipts?from=27-11-2026&tenantId=${tenant.id}`, { token: owner.token })).status).toBe(400);
    });

    it('puts the Khartoum day boundary at 22:00 UTC', async () => {
      const r = (await upload((await start()).body.id, trx(), jpeg())).body;
      await t.db.paymentReceipt.update({ where: { id: r.receiptId }, data: { uploadedAt: new Date('2026-11-26T22:30:00Z') } }); // 00:30 on the 27th in Khartoum
      const ids = async (q: string) => (await t.call('GET', `/payments/receipts?decision=ALL&limit=200${q}&tenantId=${tenant.id}`, { token: owner.token })).body.items.map((x: any) => x.id);
      expect(await ids('&from=2026-11-27&to=2026-11-27')).toContain(r.receiptId);
      expect(await ids('&from=2026-11-26&to=2026-11-26')).not.toContain(r.receiptId);
    });

    it('does not show another tenant’s receipts to any filter', async () => {
      const mine = (await upload((await start()).body.id, trx(), jpeg())).body;
      expect((await t.call('GET', `/payments/receipts?decision=ALL&limit=200&tenantId=${other.id}`, { token: owner.token })).body.items.map((x: any) => x.id)).not.toContain(mine.receiptId);
    });

    it('is admin-only, and one tenant cannot see or decide another’s receipt', async () => {
      const ref = (await start()).body;
      const r = (await upload(ref.id, trx(), jpeg())).body;
      const reseller = await t.reseller({ tenantId: tenant.id });
      expect((await t.call('GET', '/payments/receipts', { token: reseller.token })).status).toBe(403);
      expect((await t.call('GET', '/payments/receipts', { token: admin.token })).status).toBe(403); // a provider's own admin does not review: the platform owner does
      expect((await t.call('POST', `/payments/receipts/${r.receiptId}/approve`, { token: reseller.token })).status).toBe(403);
      expect((await t.download(`/payments/receipts/${r.receiptId}/image`, { token: otherAdmin.token })).status).toBe(403);
      expect((await t.call('POST', `/payments/receipts/${r.receiptId}/approve`, { token: otherAdmin.token })).status).toBe(403);
      expect((await t.call('POST', `/payments/receipts/${r.receiptId}/reject`, { token: otherAdmin.token, body: { reason: 'nope nope' } })).status).toBe(403);
    });

    it('approving an online sale delivers a working voucher exactly once', async () => {
      const ref = (await start({ mac: 'AA:BB:CC:DD:EE:01' })).body;
      const r = (await upload(ref.id, trx(), jpeg())).body;
      const ok = await t.call('POST', `/payments/receipts/${r.receiptId}/approve`, { token: owner.token });
      expect(ok.body).toEqual({ outcome: 'settled' });

      const status = (await t.call('GET', `/payments/${ref.id}/status`)).body;
      expect(status.status).toBe('PAID');
      const code = status.voucher.code;
      const voucher = await t.db.voucher.findUniqueOrThrow({ where: { username: code } });
      expect(voucher).toMatchObject({ planId: plan.id, tenantId: tenant.id, status: 'UNUSED' });
      expect(voucher.soldAt).not.toBeNull();
      expect(await t.db.radcheck.count({ where: { username: code, attribute: 'Cleartext-Password' } })).toBe(1);
      expect(await t.db.radusergroup.count({ where: { username: code } })).toBe(1);

      const ledger = await t.db.transaction.findFirstOrThrow({ where: { meta: { path: ['voucherCode'], equals: code } } });
      expect(ledger).toMatchObject({ type: 'ONLINE_SALE', status: 'SUCCEEDED' });
      expect(ledger.amount.toFixed(2)).toBe('1500.00');

      expect((await t.call('POST', `/payments/receipts/${r.receiptId}/approve`, { token: owner.token })).body).toEqual({ outcome: 'already_settled' });
      expect(await t.db.voucher.count({ where: { tenantId: tenant.id, soldAt: { not: null }, username: code } })).toBe(1);
      expect((await t.call('GET', `/payments/${ref.id}/status`)).body.voucher.code).toBe(code);
    });

    it('two admins approving at once deliver one voucher', async () => {
      const before = await t.db.voucher.count({ where: { tenantId: tenant.id } });
      const ref = (await start()).body;
      const r = (await upload(ref.id, trx(), jpeg())).body;
      const second = await t.user({ role: 'SUPER_ADMIN' });
      const results = await Promise.all([
        t.call('POST', `/payments/receipts/${r.receiptId}/approve`, { token: owner.token }),
        t.call('POST', `/payments/receipts/${r.receiptId}/approve`, { token: second.token }),
      ]);
      expect(results.map((x) => x.status)).toEqual([201, 201]);
      expect(await t.db.voucher.count({ where: { tenantId: tenant.id } })).toBe(before + 1);
    });

    it('rejecting sends the payment back to OPEN with the reason, and the customer can try again', async () => {
      const ref = (await start()).body;
      const t1 = trx();
      const r = (await upload(ref.id, t1, jpeg())).body;
      const rej = await t.call('POST', `/payments/receipts/${r.receiptId}/reject`, { token: owner.token, body: { reason: 'Amount does not match' } });
      expect(rej.body).toEqual({ status: 'REJECTED' });
      expect((await t.call('GET', `/payments/${ref.id}/status`)).body).toMatchObject({ status: 'OPEN', rejectReason: 'Amount does not match' });
      expect((await t.call('POST', `/payments/receipts/${r.receiptId}/reject`, { token: owner.token, body: { reason: 'Again again' } })).status).toBe(409);
      // The corrected receipt may reuse the same Trx. ID.
      expect((await upload(ref.id, t1, jpeg())).status).toBe(201);
      expect((await t.call('POST', `/payments/receipts/${r.receiptId}/reject`, { token: owner.token, body: { reason: 'x' } })).status).toBe(400); // reason too short
    });

    it('approving a rejected receipt is refused', async () => {
      const ref = (await start()).body;
      const r = (await upload(ref.id, trx(), jpeg())).body;
      await t.call('POST', `/payments/receipts/${r.receiptId}/reject`, { token: owner.token, body: { reason: 'Wrong account' } });
      expect((await t.call('POST', `/payments/receipts/${r.receiptId}/approve`, { token: owner.token })).status).toBe(409);
    });
  });

  describe('reseller top-ups', () => {
    it('add money to the wallet once an admin approves the receipt', async () => {
      const r = await t.reseller({ tenantId: tenant.id, balance: '100' });
      const ref = await t.call('POST', '/wallet/topups', { token: r.token, body: { amount: '2500.50' } });
      expect(ref.status).toBe(201);
      expect(ref.body).toMatchObject({ kind: 'TOPUP', amount: '2500.50', payTo: { account: ACCOUNT } });
      const up = (await upload(ref.body.id, trx(), jpeg())).body;
      expect((await t.db.reseller.findUniqueOrThrow({ where: { id: r.id } })).balance.toFixed(2)).toBe('100.00'); // not yet
      await t.call('POST', `/payments/receipts/${up.receiptId}/approve`, { token: owner.token });
      expect((await t.db.reseller.findUniqueOrThrow({ where: { id: r.id } })).balance.toFixed(2)).toBe('2600.50');
      const wallet = (await t.call('GET', '/wallet', { token: r.token })).body;
      expect(wallet.balance).toBe('2600.50');
      expect(wallet.recent[0]).toMatchObject({ type: 'TOPUP', amount: '2500.50', balanceAfter: '2600.50', status: 'SUCCEEDED', createdBy: r.userId });
      // Approving twice must not credit twice.
      await t.call('POST', `/payments/receipts/${up.receiptId}/approve`, { token: owner.token });
      expect((await t.db.reseller.findUniqueOrThrow({ where: { id: r.id } })).balance.toFixed(2)).toBe('2600.50');
    });

    it('needs a positive amount and a reseller', async () => {
      const r = await t.reseller({ tenantId: tenant.id });
      expect((await t.call('POST', '/wallet/topups', { token: r.token, body: { amount: '0' } })).status).toBe(400);
      expect((await t.call('POST', '/wallet/topups', { token: r.token, body: { amount: '10.999' } })).status).toBe(400);
      expect((await t.call('POST', '/wallet/topups', { token: admin.token, body: { amount: '100' } })).status).toBe(400);
    });
  });

  describe('without a screenshot reader', () => {
    it('says so when asked to read a statement, instead of pretending', async () => {
      const res = await t.call('POST', '/payments/statements/preview', { token: owner.token, raw: { data: jpeg(), type: 'image/jpeg' } });
      expect(res.status).toBe(503);
    });
  });

  describe('statement lines', () => {
    const lines = (n: number, trxId: string | null = null) => ({
      lines: Array.from({ length: n }, (_, i) => ({ postedOn: '2026-11-20', amount: 1500 + i, trxId: trxId ?? trx(), description: `Funds Transfer - MB #${i}` })),
    });
    it('adds confirmed credit lines and skips ones already entered', async () => {
      const body = lines(3);
      const first = await t.call('POST', '/payments/statement-lines', { token: owner.token, body: { tenantId: tenant.id, ...body } });
      expect(first.body).toEqual({ added: 3, duplicates: 0, settled: 0 });
      const again = await t.call('POST', '/payments/statement-lines', { token: owner.token, body: { tenantId: tenant.id, ...body } });
      expect(again.body).toEqual({ added: 0, duplicates: 3, settled: 0 });
      const stored = await t.db.bankStatementLine.findMany({ where: { tenantId: tenant.id, trxId: body.lines[0].trxId } });
      expect(stored[0]).toMatchObject({ kind: 'TRANSFER', status: 'UNMATCHED', imageKey: 'manual' });
      expect(stored[0].confirmedAt).not.toBeNull();
    });
    it('validates lines and is admin-only', async () => {
      expect((await t.call('POST', '/payments/statement-lines', { token: owner.token, body: { tenantId: tenant.id, lines: [] } })).status).toBe(400);
      expect((await t.call('POST', '/payments/statement-lines', { token: owner.token, body: { tenantId: tenant.id, lines: [{ postedOn: '20/11/2026', amount: 5, description: 'x' }] } })).status).toBe(400);
      const r = await t.reseller({ tenantId: tenant.id });
      expect((await t.call('POST', '/payments/statement-lines', { token: r.token, body: lines(1) })).status).toBe(403);
    });
  });
});
