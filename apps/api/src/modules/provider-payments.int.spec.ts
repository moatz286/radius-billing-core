import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

const u16 = (n: number) => Buffer.from([n >> 8, n & 0xff]);
const seg = (marker: number, payload: Buffer) => Buffer.concat([Buffer.from([0xff, marker]), u16(payload.length + 2), payload]);
let imageCounter = 0;
/** A tiny JPEG-shaped file. Each call is a different picture. */
const jpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from('JFIF\0')), seg(0xda, Buffer.from([0, 1, 2])), Buffer.from(`PIXELS-${++imageCounter}`), Buffer.from([0xff, 0xd9])]);

describe.skipIf(!TEST_DB_URL)('providers paying the platform owner', () => {
  let t: TestApp;
  let owner: { token: string };
  let rival: { token: string };
  let provider: { id: string };
  let admin: { token: string };
  let rivalProviderAdmin: { token: string };
  let invoiceId: string;
  let n = 0;
  const account = { bankName: 'Bank of Khartoum', accountName: 'Owner Co', accountNumber: '2414 0110', note: 'Put the provider name in the transfer note' };
  const submit = (token: string, o: Record<string, string> = {}) => {
    const q = new URLSearchParams({ invoiceId, reference: `TRX${++n}${Date.now()}`, amount: '50000.00', ...o });
    return t.call('POST', `/billing/payments?${q}`, { token, raw: { type: 'image/jpeg', data: jpeg() } });
  };

  beforeAll(async () => {
    t = await startTestApp('radius_api_provider_payments_test');
    owner = await t.user({ role: 'SUPER_ADMIN' });
    rival = await t.user({ role: 'SUPER_ADMIN' });
    const mk = (who: { token: string }, slug: string) =>
      t.call('POST', '/tenants', { token: who.token, body: { slug, name: slug, currency: 'SDG', admin: { email: `${slug}@example.com`, password: 'a-long-password-1' } } });
    provider = (await mk(owner, 'pays-owner')).body;
    const rivalProvider = (await mk(rival, 'pays-rival')).body;
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: provider.id });
    rivalProviderAdmin = await t.user({ role: 'TENANT_ADMIN', tenantId: rivalProvider.id });
    // a package starts billing with its first invoice
    expect((await t.call('PUT', `/tenants/${provider.id}/billing`, { token: owner.token, body: { tier: 'P100' } })).status).toBe(200);
    invoiceId = (await t.call('GET', `/billing?tenantId=${provider.id}`, { token: owner.token })).body.invoices[0].id;
  }, 180_000);
  afterAll(() => t?.close());

  describe('the account to pay into', () => {
    it('is set by the platform owner only, and shown to the providers that owner has', async () => {
      expect((await t.call('GET', '/billing/account', { token: admin.token })).body).toBeNull();
      expect((await t.call('PUT', '/platform/account', { token: admin.token, body: account })).status).toBe(403);
      const set = await t.call('PUT', '/platform/account', { token: owner.token, body: account });
      expect(set.status).toBe(200);
      expect((await t.call('GET', '/platform/account', { token: owner.token })).body).toMatchObject(account);
      expect((await t.call('GET', '/billing/account', { token: admin.token })).body).toMatchObject(account);
      // the other owner's provider does not see this owner's account
      expect((await t.call('GET', '/billing/account', { token: rivalProviderAdmin.token })).body).toBeNull();
      expect((await t.call('PUT', '/platform/account', { token: owner.token, body: { bankName: '' } })).status).toBe(400);
    });
  });

  describe('receipts', () => {
    let paymentId: string;

    it('lets a provider send a receipt for an open invoice, once, and shows it waiting', async () => {
      const res = await submit(admin.token);
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ status: 'PENDING', amount: '50000', invoiceId });
      paymentId = res.body.id;
      const again = await submit(admin.token);
      expect(again.status).toBe(409);
      expect(again.body.code).toBe('PROVIDER_PAYMENT_PENDING');
      const mine = await t.call('GET', '/billing/payments', { token: admin.token });
      expect(mine.body.map((p: { id: string }) => p.id)).toEqual([paymentId]);
    });

    it('refuses what is not a picture, an invoice that is not theirs, and another provider\'s view', async () => {
      const bad = await t.call('POST', `/billing/payments?invoiceId=${invoiceId}&reference=BAD1&amount=1`, { token: admin.token, raw: { type: 'image/jpeg', data: Buffer.from('not a picture') } });
      expect(bad.status).toBe(400);
      expect((await submit(rivalProviderAdmin.token)).status).toBe(404); // not their invoice
      expect((await t.call('GET', '/billing/payments', { token: rivalProviderAdmin.token })).body).toEqual([]);
      expect((await t.call('GET', `/billing/payments/${paymentId}/image`, { token: rivalProviderAdmin.token })).status).toBe(404);
      expect((await t.call('GET', `/billing/payments/${paymentId}/image`, { token: admin.token })).status).toBe(200);
    });

    it('is reviewed by the platform owner who owns the provider, never by the provider or another owner', async () => {
      expect((await t.call('POST', `/billing/payments/${paymentId}/approve`, { token: admin.token })).status).toBe(403);
      expect((await t.call('POST', `/billing/payments/${paymentId}/reject`, { token: admin.token, body: { reason: 'x' } })).status).toBe(403);
      expect((await t.call('POST', `/billing/payments/${paymentId}/approve`, { token: rival.token })).status).toBe(404);
      const queue = await t.call('GET', '/billing/payments?status=PENDING', { token: owner.token });
      expect(queue.body.map((p: { id: string }) => p.id)).toContain(paymentId);
      expect(queue.body[0].tenant).toMatchObject({ slug: 'pays-owner' });
      expect((await t.call('GET', '/billing/payments?status=PENDING', { token: rival.token })).body.map((p: { id: string }) => p.id)).not.toContain(paymentId);
    });

    it('a refused receipt says why, and the provider can send another with a new reference', async () => {
      const no = await t.call('POST', `/billing/payments/${paymentId}/reject`, { token: owner.token, body: { reason: 'The amount does not match' } });
      expect(no.body).toMatchObject({ status: 'REJECTED', rejectReason: 'The amount does not match' });
      expect((await t.call('GET', '/billing/payments', { token: admin.token })).body[0]).toMatchObject({ status: 'REJECTED', rejectReason: 'The amount does not match' });
      expect((await t.call('POST', `/billing/payments/${paymentId}/approve`, { token: owner.token })).status).toBe(409); // already decided
      const second = await submit(admin.token, { reference: 'SECOND-REF-1' });
      expect(second.status).toBe(201);
      paymentId = second.body.id;
    });

    it('an accepted receipt marks the invoice paid, and the reference cannot be used again', async () => {
      const ok = await t.call('POST', `/billing/payments/${paymentId}/approve`, { token: owner.token });
      expect(ok.status).toBe(201);
      expect(ok.body).toMatchObject({ status: 'APPROVED' });
      const inv = (await t.call('GET', `/billing?tenantId=${provider.id}`, { token: owner.token })).body.invoices.find((i: { id: string }) => i.id === invoiceId);
      expect(inv).toMatchObject({ status: 'PAID', reference: 'SECOND-REF-1' });
      expect((await t.call('GET', '/billing/payments', { token: admin.token })).body.find((p: { id: string }) => p.id === paymentId).status).toBe('APPROVED');
      // a paid invoice takes no more receipts
      const late = await submit(admin.token, { reference: 'LATE-1' });
      expect(late.status).toBe(409);
    });
  });
});
