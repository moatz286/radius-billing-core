import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('sales outlets', () => {
  let t: TestApp;
  let tenant: { id: string };
  let admin: { token: string };
  let otherAdmin: { token: string };
  let r1: { id: string; token: string };
  let r2: { id: string; token: string };
  let plan: any;
  let n = 0;
  const key = () => `out-key-${++n}-${Date.now()}`;
  const outlet = async (token: string, body: Record<string, unknown> = {}) => (await t.call('POST', '/outlets', { token, body: { name: `Shop ${++n}`, ...body } }));
  const sell = (token: string, body: Record<string, unknown> = {}) => t.call('POST', '/pos/sales', { token, headers: { 'idempotency-key': key() }, body: { planId: plan.id, quantity: 4, ...body } });

  beforeAll(async () => {
    t = await startTestApp('radius_api_outlets_test');
    tenant = await t.tenant('outlets');
    const other = await t.tenant('outlets-other');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    otherAdmin = await t.user({ role: 'TENANT_ADMIN', tenantId: other.id });
    r1 = await t.reseller({ tenantId: tenant.id, balance: '100000' });
    r2 = await t.reseller({ tenantId: tenant.id, balance: '100000' });
    plan = await t.plan(admin.token, { code: 'OUT', price: '200' });
  }, 180_000);
  afterAll(() => t?.close());

  it('creates, edits and lists outlets; names are unique per provider', async () => {
    const res = await outlet(admin.token, { name: 'Corner shop', phone: '0912', address: 'Main st' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: 'Corner shop', resellerId: null, isActive: true, stats: { batches: 0, cards: 0, used: 0, handedValue: '0.00' } });
    expect((await outlet(admin.token, { name: 'Corner shop' })).status).toBe(409);
    const up = await t.call('PATCH', `/outlets/${res.body.id}`, { token: admin.token, body: { phone: null, notes: 'closed Fridays', name: 'Corner store' } });
    expect(up.body).toMatchObject({ name: 'Corner store', phone: null, notes: 'closed Fridays' });
    expect((await t.call('GET', '/outlets?q=corner', { token: admin.token })).body.map((o: any) => o.id)).toContain(res.body.id);
    expect((await t.call('GET', '/outlets?q=nothing-like-it', { token: admin.token })).body).toEqual([]);
    expect((await t.call('GET', '/outlets', { token: otherAdmin.token })).body.map((o: any) => o.id)).not.toContain(res.body.id);
    expect((await t.call('PATCH', `/outlets/${res.body.id}`, { token: otherAdmin.token, body: { name: 'x' } })).status).toBe(404);
  });

  it('hands a sale to an outlet and reports what was handed over and what was used', async () => {
    const o = (await outlet(r1.token)).body;
    expect(o.resellerId).toBe(r1.id); // a reseller's outlet is theirs
    const sale = await sell(r1.token, { outletId: o.id });
    expect(sale.status).toBe(201);
    await sell(r1.token, { outletId: o.id, quantity: 1 });
    const codes: string[] = sale.body.codes;
    await t.db.voucher.updateMany({ where: { username: { in: codes.slice(0, 3) } }, data: { status: 'ACTIVE' } });
    const detail = (await t.call('GET', `/outlets/${o.id}`, { token: r1.token })).body;
    expect(detail.stats).toEqual({ batches: 2, cards: 5, unused: 2, used: 3, handedValue: '1000.00', usedValue: '600.00' });
    const first = detail.batches.find((b: any) => b.id === sale.body.batchId);
    expect(first).toMatchObject({ planCode: 'OUT', quantity: 4, used: 3, unused: 1 });
    const listed = (await t.call('GET', '/outlets', { token: r1.token })).body.find((x: any) => x.id === o.id);
    expect(listed.stats.cards).toBe(5);
  });

  it('refuses another distributor\'s outlet, or the provider\'s, for a reseller; and a reseller\'s for the provider', async () => {
    const mine = (await outlet(r1.token)).body;
    const providers = (await outlet(admin.token)).body;
    expect((await sell(r2.token, { outletId: mine.id })).status).toBe(404);
    expect((await sell(r1.token, { outletId: providers.id })).status).toBe(404);
    expect((await sell(admin.token, { outletId: mine.id })).status).toBe(404);
    expect((await sell(admin.token, { outletId: providers.id })).status).toBe(201);
    expect((await t.call('GET', `/outlets/${mine.id}`, { token: r2.token })).status).toBe(404);
    expect((await t.call('GET', '/outlets', { token: r2.token })).body.map((x: any) => x.id)).not.toContain(mine.id);
    expect((await t.call('GET', '/outlets', { token: admin.token })).body.map((x: any) => x.id)).toEqual(expect.arrayContaining([mine.id, providers.id]));
    expect((await outlet(r1.token, { resellerId: r2.id })).status).toBe(404);
    expect((await outlet(admin.token, { resellerId: r2.id })).body.resellerId).toBe(r2.id);
  });

  it('does not retry a sale to a different outlet under the same key, and refunded cards leave the count', async () => {
    const a = (await outlet(r1.token)).body;
    const b = (await outlet(r1.token)).body;
    const k = key();
    const call = (outletId: string) => t.call('POST', '/pos/sales', { token: r1.token, headers: { 'idempotency-key': k }, body: { planId: plan.id, quantity: 2, outletId } });
    const first = await call(a.id);
    expect(first.status).toBe(201);
    expect((await call(a.id)).body.replayed).toBe(true);
    const clash = await call(b.id);
    expect(clash.status).toBe(409);
    expect(clash.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await t.call('POST', `/sales/${first.body.transactionId}/refund`, { token: admin.token })).status).toBe(201);
    expect((await t.call('GET', `/outlets/${a.id}`, { token: r1.token })).body.stats).toMatchObject({ cards: 0, handedValue: '0.00' });
  });

  it('assigns an admin batch to an outlet, moves it, and takes it back', async () => {
    const o = (await outlet(admin.token)).body;
    const made = await t.call('POST', '/voucher-batches', { token: admin.token, body: { planId: plan.id, quantity: 3, outletId: o.id } });
    expect(made.status).toBe(201);
    expect(made.body.outletId).toBe(o.id);
    expect((await t.call('GET', `/outlets/${o.id}`, { token: admin.token })).body.stats).toMatchObject({ batches: 1, cards: 3, unused: 3, handedValue: '600.00' });
    const loose = (await t.call('POST', '/voucher-batches', { token: admin.token, body: { planId: plan.id, quantity: 2 } })).body;
    expect((await t.call('PATCH', `/batches/${loose.id}/outlet`, { token: admin.token, body: { outletId: o.id } })).body).toEqual({ id: loose.id, outletId: o.id });
    expect((await t.call('GET', `/outlets/${o.id}`, { token: admin.token })).body.stats.cards).toBe(5);
    await t.call('PATCH', `/batches/${loose.id}/outlet`, { token: admin.token, body: { outletId: null } });
    expect((await t.call('GET', `/outlets/${o.id}`, { token: admin.token })).body.stats.cards).toBe(3);
    const reseller = (await outlet(r1.token)).body;
    expect((await t.call('PATCH', `/batches/${loose.id}/outlet`, { token: admin.token, body: { outletId: reseller.id } })).status).toBe(404); // another owner
    expect((await t.call('PATCH', `/batches/${loose.id}/outlet`, { token: otherAdmin.token, body: { outletId: null } })).status).toBe(404);
    expect((await t.call('PATCH', `/batches/${loose.id}/outlet`, { token: r1.token, body: { outletId: null } })).status).toBe(404); // not theirs
  });

  it('refuses a deactivated outlet for new sales, and deleting one keeps the batches', async () => {
    const o = (await outlet(r1.token)).body;
    const sale = await sell(r1.token, { outletId: o.id });
    await t.call('PATCH', `/outlets/${o.id}`, { token: r1.token, body: { isActive: false } });
    expect((await sell(r1.token, { outletId: o.id })).status).toBe(404);
    expect((await t.call('GET', '/outlets?active=false', { token: r1.token })).body.map((x: any) => x.id)).toContain(o.id);
    const gone = await t.call('DELETE', `/outlets/${o.id}`, { token: r1.token });
    expect(gone.body).toEqual({ deleted: true, releasedBatches: 1 });
    expect((await t.db.voucherBatch.findUniqueOrThrow({ where: { id: sale.body.batchId } })).outletId).toBeNull();
  });
});
