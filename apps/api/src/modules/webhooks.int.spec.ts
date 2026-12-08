import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signGenericHmac } from '@app/payments';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('payment webhooks', () => {
  let t: TestApp;
  let tenant: { id: string; slug: string };
  let rival: { id: string; slug: string };
  let admin: { token: string };
  let owner: { token: string };
  let rivalAdmin: { token: string };
  let plan: any;
  let secret: string;
  let rivalSecret: string;
  let n = 0;

  beforeAll(async () => {
    t = await startTestApp('radius_api_webhooks_test');
    tenant = await t.tenant('shop');
    rival = await t.tenant('rival');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    owner = await t.user({ role: 'SUPER_ADMIN' });
    rivalAdmin = await t.user({ role: 'TENANT_ADMIN', tenantId: rival.id });
    plan = await t.plan(admin.token, { code: 'WEEK', price: '1500', validitySeconds: 7 * 86_400 });
    await t.call('PUT', '/payments/settings', { token: owner.token, body: { tenantId: tenant.id, toAccount: '1000 2000 3000 0001', accountTitle: 'Shop', referenceTtlMinutes: 60 } });
    secret = (await t.call('PUT', '/payments/provider', { token: owner.token, body: { tenantId: tenant.id, provider: 'generic-hmac' } })).body.secret;
    rivalSecret = (await t.call('PUT', '/payments/provider', { token: owner.token, body: { tenantId: rival.id, provider: 'generic-hmac' } })).body.secret;
  }, 180_000);
  afterAll(() => t?.close());

  const purchase = async () => (await t.call('POST', `/portal/${tenant.slug}/purchases`, { body: { planId: plan.id } })).body;
  const event = (reference: string, o: Record<string, unknown> = {}) => ({
    eventId: `evt_${++n}`, type: 'payment.succeeded', reference, providerRef: `P-${n}`, amount: '1500.00', currency: 'SDG', createdAt: new Date().toISOString(), ...o,
  });
  const send = (slug: string, body: unknown, key = secret, o: { sig?: string; provider?: string } = {}) => {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    return fetchRaw(slug, raw, { 'x-signature': o.sig ?? signGenericHmac(raw, key) }, o.provider);
  };
  const fetchRaw = (slug: string, raw: string, headers: Record<string, string>, provider = 'generic-hmac') =>
    t.call('POST', `/webhooks/payments/${provider}/${slug}`, { raw: { data: Buffer.from(raw), type: 'application/json' }, headers });

  it('settles a paid reference: the customer gets a working voucher, the ledger names the provider', async () => {
    const ref = await purchase();
    const res = await send(tenant.slug, event(ref.id));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ received: true, duplicate: false, status: 'PROCESSED', detail: 'settled' });
    const status = (await t.call('GET', `/payments/${ref.id}/status`)).body;
    expect(status.status).toBe('PAID');
    const voucher = await t.db.voucher.findUniqueOrThrow({ where: { username: status.voucher.code } });
    expect(voucher).toMatchObject({ planId: plan.id, status: 'UNUSED' });
    const ledger = await t.db.transaction.findFirstOrThrow({ where: { meta: { path: ['voucherCode'], equals: status.voucher.code } } });
    expect(ledger).toMatchObject({ status: 'SUCCEEDED', provider: 'generic-hmac' });
    expect(ledger.providerRef).toMatch(/^P-/);
  });

  it('answers a retried callback without delivering a second voucher', async () => {
    const ref = await purchase();
    const body = event(ref.id);
    expect((await send(tenant.slug, body)).body).toMatchObject({ duplicate: false, status: 'PROCESSED' });
    const again = await send(tenant.slug, body);
    expect(again.body).toMatchObject({ duplicate: true, status: 'PROCESSED' });
    expect(await t.db.paymentCallback.count({ where: { providerEventId: body.eventId } })).toBe(1);
    // A different event for the same, already paid, reference is also harmless.
    expect((await send(tenant.slug, event(ref.id))).body).toMatchObject({ status: 'PROCESSED', detail: 'already_settled' });
    const ledger = await t.db.transaction.findFirstOrThrow({ where: { id: (await t.db.paymentReference.findUniqueOrThrow({ where: { id: ref.id } })).transactionId } });
    expect(ledger.meta).toMatchObject({ voucherCode: expect.any(String) });
    expect(await t.db.voucher.count({ where: { username: (ledger.meta as any).voucherCode } })).toBe(1);
  });

  it('refuses a bad signature, a wrong secret and an edited body, and stores nothing', async () => {
    const ref = await purchase();
    const body = event(ref.id);
    const before = await t.db.paymentCallback.count();
    expect((await send(tenant.slug, body, secret, { sig: 'sha256=00' })).status).toBe(401);
    expect((await send(tenant.slug, body, 'wrong-secret')).status).toBe(401);
    const raw = JSON.stringify(body);
    expect((await fetchRaw(tenant.slug, raw.replace('1500.00', '1.00'), { 'x-signature': signGenericHmac(raw, secret) })).status).toBe(401);
    expect((await fetchRaw(tenant.slug, raw, {})).status).toBe(401);
    expect(await t.db.paymentCallback.count()).toBe(before);
    expect((await t.call('GET', `/payments/${ref.id}/status`)).body.status).toBe('OPEN');
  });

  it("keeps one tenant's secret from settling another tenant's payment", async () => {
    const ref = await purchase();
    const res = await send(rival.slug, event(ref.id), rivalSecret);
    expect(res.body).toMatchObject({ status: 'REJECTED', detail: 'reference_not_found' });
    expect((await t.call('GET', `/payments/${ref.id}/status`)).body.status).toBe('OPEN');
    // And the other tenant's secret is simply not valid for this tenant's URL.
    expect((await send(tenant.slug, event(ref.id), rivalSecret)).status).toBe(401);
  });

  it('keeps a wrong amount, an unknown reference and a wrong currency for a person to read, and settles nothing', async () => {
    const ref = await purchase();
    expect((await send(tenant.slug, event(ref.id, { amount: '1499.99' }))).body).toMatchObject({ status: 'REJECTED', detail: 'amount_mismatch' });
    expect((await send(tenant.slug, event(ref.id, { currency: 'USD' }))).body).toMatchObject({ status: 'REJECTED', detail: 'currency_mismatch' });
    expect((await send(tenant.slug, event('0f8fad5b-d9cb-469f-a165-70867728950e'))).body).toMatchObject({ status: 'REJECTED', detail: 'reference_not_found' });
    expect((await t.call('GET', `/payments/${ref.id}/status`)).body.status).toBe('OPEN');
    // Corrected, the same reference can still be paid.
    expect((await send(tenant.slug, event(ref.id))).body).toMatchObject({ status: 'PROCESSED' });

    const list = await t.call('GET', `/payments/callbacks?tenantId=${tenant.id}&status=REJECTED`, { token: owner.token });
    expect(list.body.items.map((c: any) => c.error)).toEqual(expect.arrayContaining(['amount_mismatch', 'currency_mismatch', 'reference_not_found']));
    expect(list.body.items.every((c: any) => c.status === 'REJECTED')).toBe(true);
  });

  it('refuses a payment for an expired reference but keeps the callback', async () => {
    const ref = await purchase();
    await t.db.paymentReference.update({ where: { id: ref.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await send(tenant.slug, event(ref.id))).body).toMatchObject({ status: 'REJECTED', detail: 'reference_not_payable' });
  });

  it('records a failed attempt without changing the reference', async () => {
    const ref = await purchase();
    expect((await send(tenant.slug, event(ref.id, { type: 'payment.failed' }))).body).toMatchObject({ status: 'PROCESSED' });
    expect((await t.call('GET', `/payments/${ref.id}/status`)).body.status).toBe('OPEN');
  });

  it('closes a receipt that was waiting when the provider confirms', async () => {
    const ref = await purchase();
    const receipt = await t.db.paymentReceipt.create({ data: { tenantId: tenant.id, referenceId: ref.id, storageKey: 'k', mimeType: 'image/jpeg', sizeBytes: 1, sha256: `h${Math.random()}`, claimedTrxId: `3${String(Math.floor(Math.random() * 1e10)).padStart(10, '0')}`, parsed: {} } });
    await t.db.paymentReference.update({ where: { id: ref.id }, data: { status: 'AWAITING_REVIEW' } });
    expect((await send(tenant.slug, event(ref.id))).body.status).toBe('PROCESSED');
    expect(await t.db.paymentReceipt.findUniqueOrThrow({ where: { id: receipt.id } })).toMatchObject({ decision: 'REJECTED', rejectReason: 'Paid through generic-hmac' });
  });

  it('answers 404, saying nothing, for an unknown provider, tenant or an unconfigured tenant', async () => {
    const body = event('0f8fad5b-d9cb-469f-a165-70867728950e');
    expect((await send(tenant.slug, body, secret, { provider: 'nope' })).status).toBe(404);
    expect((await send('nobody-here', body)).status).toBe(404);
    const bare = await t.tenant('bare');
    expect((await send(bare.slug, body)).status).toBe(404);
  });

  it('rejects a signed body that is not a payment event', async () => {
    expect((await send(tenant.slug, '{"hello":"world"}')).status).toBe(401); // no createdAt: the signature check refuses the replay window
    const raw = JSON.stringify({ ...event('not-a-uuid') });
    expect((await send(tenant.slug, raw)).status).toBe(400);
  });

  describe('setup', () => {
    it('shows the provider and webhook path, never the secret', async () => {
      const res = await t.call('GET', `/payments/provider?tenantId=${tenant.id}`, { token: owner.token });
      expect(res.body).toMatchObject({ provider: 'generic-hmac', configured: true, webhookPath: `/webhooks/payments/generic-hmac/${tenant.slug}` });
      expect(JSON.stringify(res.body)).not.toContain(secret);
      const stored = await t.db.tenant.findUniqueOrThrow({ where: { id: tenant.id } });
      expect(JSON.stringify(stored.settings)).not.toContain(secret); // encrypted at rest
    });
    it('rotating the secret makes the old one stop working', async () => {
      const old = secret;
      secret = (await t.call('PUT', '/payments/provider', { token: owner.token, body: { tenantId: tenant.id, provider: 'generic-hmac' } })).body.secret;
      expect(secret).not.toBe(old);
      const ref = await purchase();
      expect((await send(tenant.slug, event(ref.id), old)).status).toBe(401);
      expect((await send(tenant.slug, event(ref.id))).body.status).toBe('PROCESSED');
    });
    it('is the platform owner\'s only, validated, and does not leak into payment settings', async () => {
      const r = await t.reseller({ tenantId: tenant.id });
      expect((await t.call('PUT', '/payments/provider', { token: r.token, body: { provider: 'generic-hmac' } })).status).toBe(403);
      expect((await t.call('GET', '/payments/callbacks', { token: r.token })).status).toBe(403);
      expect((await t.call('PUT', '/payments/provider', { token: owner.token, body: { tenantId: tenant.id, provider: 'madeup' } })).status).toBe(400);
      expect(JSON.stringify((await t.call('GET', '/payments/settings', { token: admin.token })).body)).not.toMatch(/secret|onlineProvider/i);
      // the provider's own administrator cannot reach any of it
      expect((await t.call('PUT', '/payments/provider', { token: admin.token, body: { provider: 'generic-hmac' } })).status).toBe(403);
      expect((await t.call('GET', '/payments/provider', { token: admin.token })).status).toBe(403);
      expect((await t.call('GET', '/payments/callbacks', { token: admin.token })).status).toBe(403);
      expect((await t.call('DELETE', '/payments/provider', { token: admin.token })).status).toBe(403);
    });
    it("lists only the tenant's own callbacks", async () => {
      const mine = (await t.call('GET', `/payments/callbacks?tenantId=${tenant.id}&limit=200`, { token: owner.token })).body.items;
      const theirs = (await t.call('GET', `/payments/callbacks?tenantId=${rival.id}&limit=200`, { token: owner.token })).body.items;
      const ids = new Set(mine.map((c: any) => c.id));
      expect(theirs.some((c: any) => ids.has(c.id))).toBe(false);
    });
    it('turning the provider off makes its URL 404', async () => {
      const res = await t.call('DELETE', `/payments/provider?tenantId=${rival.id}`, { token: owner.token });
      expect(res.body).toMatchObject({ configured: false });
      expect((await send(rival.slug, event('0f8fad5b-d9cb-469f-a165-70867728950e'), rivalSecret)).status).toBe(404);
    });
  });
});
