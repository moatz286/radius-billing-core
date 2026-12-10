import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('importing cards from another system', () => {
  let t: TestApp;
  let tenant: { id: string };
  let admin: { token: string };
  let otherAdmin: { token: string };
  let reseller: { token: string; id: string };
  let plan: any;
  const imp = (token: string, body: Record<string, unknown>) => t.call('POST', '/voucher-batches/import', { token, body });

  beforeAll(async () => {
    t = await startTestApp('radius_api_vimport_test');
    tenant = await t.tenant('vimport');
    const other = await t.tenant('vimport-other');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    otherAdmin = await t.user({ role: 'TENANT_ADMIN', tenantId: other.id });
    reseller = await t.reseller({ tenantId: tenant.id, balance: '1000' });
    plan = await t.plan(admin.token, { code: 'IMP', price: '1000', validitySeconds: 86_400 });
  }, 180_000);
  afterAll(() => t?.close());

  it('keeps the printed codes, makes them loginable, and reports what it skipped', async () => {
    const r = await imp(admin.token, { planId: plan.id, codes: ['abcd1234', ' ZZ99YY88 ', 'ABCD1234', 'no', 'bad code!'] });
    expect(r.status).toBe(201);
    expect(r.body.imported).toBe(2);
    expect(r.body.skipped).toEqual(expect.arrayContaining([{ code: 'ABCD1234', reason: 'duplicate' }, { code: 'no', reason: 'invalid' }, { code: 'bad code!', reason: 'invalid' }]));
    const list = await t.call('GET', '/vouchers?q=ABCD', { token: admin.token });
    expect(list.body.items[0]).toMatchObject({ code: 'ABCD1234', status: 'UNUSED', planCode: 'IMP' });
    expect(await t.db.radcheck.count({ where: { username: { in: ['ABCD1234', 'ZZ99YY88'] } } })).toBe(2);
    expect(await t.db.voucherBatch.findUniqueOrThrow({ where: { id: r.body.id } })).toMatchObject({ status: 'READY', quantity: 2 });
    expect(await t.db.auditLog.count({ where: { tenantId: tenant.id, action: 'voucher-batch.import' } })).toBe(1);
  });

  it('skips a code that is already a card, in any provider, and imports nothing when all clash', async () => {
    const again = await imp(admin.token, { planId: plan.id, codes: ['ABCD1234', 'NEWC0DE1'] });
    expect(again.body).toMatchObject({ imported: 1, skipped: [{ code: 'ABCD1234', reason: 'exists' }] });
    const foreign = await imp(otherAdmin.token, { planId: plan.id, codes: ['QWER5678'] });
    expect(foreign.status).toBe(404); // not their plan
    const none = await imp(admin.token, { planId: plan.id, codes: ['ABCD1234'] });
    expect(none.body).toEqual({ id: null, imported: 0, skipped: [{ code: 'ABCD1234', reason: 'exists' }] });
  });

  it('is for administrators with the voucher permission only, and checks the reseller', async () => {
    expect((await imp(reseller.token, { planId: plan.id, codes: ['ABCD9999'] })).status).toBe(403);
    expect((await imp(admin.token, { planId: plan.id, codes: ['ABCD9999'], resellerId: '00000000-0000-4000-8000-000000000000' })).status).toBe(404);
    const ok = await imp(admin.token, { planId: plan.id, codes: ['RSLR0001'], resellerId: reseller.id });
    expect(ok.body.imported).toBe(1);
    expect((await t.call('GET', '/vouchers?q=RSLR0001', { token: reseller.token })).body.items).toHaveLength(1);
    expect((await imp(admin.token, { planId: plan.id, codes: [] })).status).toBe(400);
  });
});
