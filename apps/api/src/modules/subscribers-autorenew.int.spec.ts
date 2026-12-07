import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { autoRenewSubscribers } from '@app/radius';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('subscriber auto-renew', () => {
  let t: TestApp;
  let tenant: { id: string };
  let admin: { id: string; token: string };
  let plan: any; // 1000, 30 days
  let n = 0;
  const key = () => `ar-key-${++n}-${Date.now()}`;
  const hour = 3_600_000;

  beforeAll(async () => {
    t = await startTestApp('radius_api_autorenew_test');
    tenant = await t.tenant('autorenew');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    plan = await t.plan(admin.token, { code: 'AR', price: '1000', validitySeconds: 30 * 86_400 });
  }, 180_000);
  afterAll(() => t?.close());

  const make = async (token: string, o: Record<string, unknown> = {}) =>
    (await t.call('POST', '/subscribers', { token, headers: { 'idempotency-key': key() }, body: { username: `ar${++n}${Date.now() % 100000}`, fullName: 'A', planId: plan.id, autoRenew: true, ...o } })).body.subscriber;
  const topup = (token: string, id: string, amount: string) => t.call('POST', `/subscribers/${id}/balance`, { token, headers: { 'idempotency-key': key() }, body: { amount } });
  /** Makes the paid period end `ago` ms ago, as time passing would. */
  const lapse = async (id: string, ago = 60_000) => {
    const at = new Date(Date.now() - ago);
    const s = await t.db.subscriber.update({ where: { id }, data: { expiresAt: at } });
    await t.db.$executeRaw`UPDATE radcheck SET value = ${at.toISOString()} WHERE username = ${s.username} AND attribute = 'Expiration'`;
  };
  const get = async (id: string) => (await t.call('GET', `/subscribers/${id}`, { token: admin.token })).body;
  const run = () => autoRenewSubscribers(t.db as any);

  it('renews one period from the balance when the period ends, and writes the ledger', async () => {
    const s = await make(admin.token);
    expect(s.autoRenew).toBe(true);
    await topup(admin.token, s.id, '2500');
    await lapse(s.id);
    const before = Date.now();
    expect(await run()).toMatchObject({ renewed: 1, failed: 0 });
    const after = await get(s.id);
    expect(after).toMatchObject({ status: 'ACTIVE', balance: '1500.00', autoRenew: true, autoRenewError: null });
    expect(new Date(after.expiresAt).getTime()).toBeGreaterThan(before + 29 * 86_400_000);
    const ledger = (await t.call('GET', `/subscribers/${s.id}/ledger`, { token: admin.token })).body.items;
    expect(ledger[0]).toMatchObject({ kind: 'RENEWAL', amount: '-1000.00', balanceAfter: '1500.00' });
    const trx = await t.db.transaction.findFirstOrThrow({ where: { subscriberId: s.id, idempotencyKey: { startsWith: 'subscription:auto:' } } });
    expect(trx).toMatchObject({ type: 'SUBSCRIPTION', createdBy: null, shiftId: null });
    expect(trx.amount.toFixed(2)).toBe('-1000.00');
    const row = await t.db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM radcheck WHERE username = ${s.username} AND attribute = 'Auth-Type'`;
    expect(row[0].n).toBe(0); // the login is open
  });

  it('does it once: a second run in the same minute finds nothing, and a period not yet over is left alone', async () => {
    const s = await make(admin.token);
    await topup(admin.token, s.id, '5000');
    expect(await run()).toMatchObject({ renewed: 0 }); // not due
    await lapse(s.id);
    expect((await run()).renewed).toBe(1);
    expect((await run()).renewed).toBe(0);
    expect((await get(s.id)).balance).toBe('4000.00');
  });

  it('leaves a subscriber who did not opt in, and one who is disabled', async () => {
    const off = await make(admin.token, { autoRenew: false });
    const dis = await make(admin.token);
    await topup(admin.token, off.id, '3000');
    await topup(admin.token, dis.id, '3000');
    await t.call('POST', `/subscribers/${dis.id}/disable`, { token: admin.token });
    await lapse(off.id);
    await lapse(dis.id);
    await run();
    expect((await get(off.id)).balance).toBe('3000.00');
    expect((await get(dis.id)).balance).toBe('3000.00');
  });

  it('never goes into debt: a short balance records why, and a top-up renews at the next run, even an expired one', async () => {
    const s = await make(admin.token);
    await topup(admin.token, s.id, '400');
    await lapse(s.id);
    expect(await run()).toMatchObject({ renewed: 0 });
    expect(await get(s.id)).toMatchObject({ balance: '400.00', autoRenewError: 'BALANCE_INSUFFICIENT' });
    await t.db.subscriber.update({ where: { id: s.id }, data: { status: 'EXPIRED' } }); // what the lifecycle does next
    await topup(admin.token, s.id, '700');
    expect((await run()).renewed).toBe(1);
    expect(await get(s.id)).toMatchObject({ status: 'ACTIVE', balance: '100.00', autoRenewError: null });
  });

  it('charges the reseller\'s wallet at their discount, and refuses cleanly when the wallet cannot cover it', async () => {
    const r = await t.reseller({ tenantId: tenant.id, balance: '900', creditLimit: '0', discountPct: '10' });
    const s = await make(r.token);
    expect((await t.db.reseller.findUniqueOrThrow({ where: { id: r.id } })).balance.toFixed(2)).toBe('0.00'); // the first period cost 900
    await topup(r.token, s.id, '2000');
    await lapse(s.id);
    expect(await run()).toMatchObject({ renewed: 0, failed: 1 });
    expect(await get(s.id)).toMatchObject({ balance: '2000.00', autoRenewError: 'WALLET_INSUFFICIENT' });
    // Backed off: not retried straight away...
    expect((await run()).failed).toBe(0);
    // ...but is once the wallet is filled and the wait is over.
    await t.db.reseller.update({ where: { id: r.id }, data: { balance: '5000' } });
    await t.db.subscriber.update({ where: { id: s.id }, data: { autoRenewFailedAt: new Date(Date.now() - hour) } });
    expect((await run()).renewed).toBe(1);
    expect((await t.db.reseller.findUniqueOrThrow({ where: { id: r.id } })).balance.toFixed(2)).toBe('4100.00');
    const trx = await t.db.transaction.findFirstOrThrow({ where: { subscriberId: s.id, idempotencyKey: { startsWith: 'subscription:auto:' } } });
    expect(trx.amount.toFixed(2)).toBe('-900.00');
    expect(trx.meta).toMatchObject({ retailTotal: '1000.00', walletCost: '900.00', auto: true });
  });

  it('aligns the new period to the provider\'s expiry hour', async () => {
    await t.call('PATCH', '/settings/subscribers', { token: admin.token, body: { expiryHour: 6 } });
    const s = await make(admin.token);
    await topup(admin.token, s.id, '1000');
    await lapse(s.id);
    await run();
    const e = new Date((await get(s.id)).expiresAt);
    expect(new Date(e.getTime() + 2 * hour).getUTCHours()).toBe(6);
    await t.call('PATCH', '/settings/subscribers', { token: admin.token, body: { expiryHour: null } });
  });

  it('is switched on and off by PATCH and by bulk, filterable, and a seller reaches only their own', async () => {
    const r = await t.reseller({ tenantId: tenant.id, balance: '100000' });
    const mine = await make(r.token, { autoRenew: false });
    const other = await make(admin.token, { autoRenew: false });
    expect((await t.call('PATCH', `/subscribers/${mine.id}`, { token: r.token, body: { autoRenew: true } })).body.autoRenew).toBe(true);
    const bulk = await t.call('POST', '/subscribers/bulk', { token: r.token, body: { action: 'setAutoRenew', enabled: false, ids: [mine.id, other.id] } });
    expect(bulk.body).toMatchObject({ succeeded: 1, failed: 1 });
    expect((await get(mine.id)).autoRenew).toBe(false);
    const on = await t.call('GET', `/subscribers?autoRenew=true&q=${other.username}`, { token: admin.token });
    expect(on.body.items).toHaveLength(0);
    const off = await t.call('GET', `/subscribers?autoRenew=false&q=${other.username}`, { token: admin.token });
    expect(off.body.items).toHaveLength(1);
    expect((await t.call('POST', '/subscribers/bulk', { token: admin.token, body: { action: 'setAutoRenew', ids: [other.id] } })).status).toBe(400);
  });
});
