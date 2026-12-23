import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('replacing a sold card', () => {
  let t: TestApp;
  let tenant: { id: string };
  let admin: { token: string };
  let other: { token: string };
  let plan: any;
  let n = 0;
  beforeAll(async () => {
    t = await startTestApp('radius_api_reissue_test');
    tenant = await t.tenant('reissue');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    other = await t.user({ role: 'TENANT_ADMIN', tenantId: (await t.tenant('reissue-b')).id });
    plan = await t.plan(admin.token, { code: 'RE', price: '1000' });
  }, 180_000);
  afterAll(() => t?.close());

  const sell = async (quantity = 1, token = admin.token) => {
    const k = `reissue-key-${++n}-${Date.now()}`;
    const r = await t.call('POST', '/pos/sales', { token, headers: { 'idempotency-key': k }, body: { planId: plan.id, quantity } });
    expect(r.status).toBe(201);
    return { key: k, ...r.body } as { key: string; codes: string[]; transactionId: string };
  };
  const reissue = (code: string, token = admin.token) => t.call('POST', `/vouchers/${code}/reissue`, { token });
  const canLogIn = async (code: string) => (await t.db.radcheck.count({ where: { username: code, attribute: 'Cleartext-Password' } })) === 1;

  it('gives one working card for the old one, however often it is asked', async () => {
    const { codes: [old], transactionId } = await sell();
    await t.db.voucherUsage.update({ where: { username: old! }, data: { closedOctets: -500n } }); // added gigabytes
    const before = await t.db.voucher.findUniqueOrThrow({ where: { username: old! } });
    const answers = await Promise.all([reissue(old!), reissue(old!), reissue(old!)]);
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    const codes = new Set(answers.map((a) => a.body.code));
    expect(codes.size).toBe(1);
    expect(answers.filter((a) => !a.body.replayed)).toHaveLength(1);
    const fresh = [...codes][0] as string;
    expect(answers[0].body).toMatchObject({ replaces: old, status: 'UNUSED', batchId: before.batchId, soldAt: before.soldAt!.toISOString() });
    expect(await canLogIn(old!)).toBe(false);
    expect(await canLogIn(fresh)).toBe(true);
    expect((await t.db.voucherUsage.findUniqueOrThrow({ where: { username: fresh } })).closedOctets).toBe(-500n);
    // One sold card on the screen, and no second sale.
    const sold = (await t.call('GET', `/vouchers?view=sold&batchId=${before.batchId}`, { token: admin.token })).body.items;
    expect(sold.map((v: any) => v.code)).toEqual([fresh]);
    expect(await t.db.transaction.count({ where: { batchId: before.batchId } })).toBe(1);
    expect((await t.call('POST', `/vouchers/${old}/enable`, { token: admin.token })).status).toBe(404);
    // The sale can still be refunded, which ends the new card.
    expect((await t.call('POST', `/sales/${transactionId}/refund`, { token: admin.token })).status).toBeLessThan(300);
    expect(await canLogIn(fresh)).toBe(false);
  });

  it('a retried sale hands back the card that works now', async () => {
    const s = await sell(2);
    const fresh = (await reissue(s.codes[0]!)).body.code;
    const again = await t.call('POST', '/pos/sales', { token: admin.token, headers: { 'idempotency-key': s.key }, body: { planId: plan.id, quantity: 2 } });
    expect(again.body.codes).toEqual([fresh, s.codes[1]].sort());
  });

  it('refuses a card that was used, not sold, or is not theirs', async () => {
    const { codes } = await sell(3);
    await t.db.voucher.update({ where: { username: codes[0] }, data: { status: 'ACTIVE', activatedAt: new Date() } });
    // Online, though the job has not marked it in use yet.
    await t.db.$executeRawUnsafe(`INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime) VALUES ('r1', 'r1', $1, '10.200.9.9', now())`, codes[1]);
    const stock = (await t.call('POST', '/voucher-batches', { token: admin.token, body: { planId: plan.id, quantity: 1 } })).body.codes[0];
    for (const code of [codes[0]!, codes[1]!, stock]) {
      const r = await reissue(code);
      expect([r.status, r.body.code]).toEqual([409, 'VOUCHER_NOT_REISSUABLE']);
      expect(await canLogIn(code)).toBe(true);
    }
    expect((await reissue(codes[2]!, other.token)).status).toBe(404);
    const seller = await t.reseller({ tenantId: tenant.id });
    expect((await reissue(codes[2]!, seller.token)).status).toBe(403);
  });
});
