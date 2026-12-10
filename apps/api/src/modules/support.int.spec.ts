import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('support tickets and FAQ', () => {
  let t: TestApp;
  let tenant: { id: string };
  let admin: { id: string; token: string };
  let otherAdmin: { token: string };
  let owner: { token: string };
  let plan: any;
  let n = 0;
  const PW = 'secret-pass1';
  const make = async () =>
    (await t.call('POST', '/subscribers', { token: admin.token, headers: { 'idempotency-key': `sup-${++n}-${Date.now()}` }, body: { username: `sp${n}${Date.now() % 100000}`, fullName: 'Cust', planId: plan.id, password: PW } })).body.subscriber;
  const signIn = async (username: string) => (await t.call('POST', '/app/login', { body: { username, password: PW } })).body.accessToken as string;
  const mine = (token: string, method: string, path: string, body?: unknown) => t.call(method, path, { token, body });

  beforeAll(async () => {
    t = await startTestApp('radius_api_support_test');
    tenant = await t.tenant('support');
    const other = await t.tenant('support-other');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    otherAdmin = await t.user({ role: 'TENANT_ADMIN', tenantId: other.id });
    owner = await t.user({ role: 'SUPER_ADMIN' });
    plan = await t.plan(admin.token, { code: 'SUP', price: '1000', validitySeconds: 30 * 86_400 });
    await t.call('PATCH', '/settings/customer-app', { token: owner.token, body: { tenantId: tenant.id, enabled: true } });
  }, 180_000);
  afterAll(() => t?.close());

  it('a customer opens a ticket, staff answer, the customer replies, staff close it', async () => {
    const s = await make();
    const token = await signIn(s.username);
    const opened = await mine(token, 'POST', '/app/tickets', { subject: 'Slow internet', body: 'Since yesterday' });
    expect(opened.status).toBe(201);
    expect(opened.body).toMatchObject({ subject: 'Slow internet', status: 'OPEN' });
    const id = opened.body.id;

    const list = await mine(admin.token, 'GET', '/support/tickets?status=OPEN');
    expect(list.body.openCount).toBeGreaterThanOrEqual(1);
    expect(list.body.items.find((x: any) => x.id === id)).toMatchObject({ subscriber: { username: s.username } });

    const answered = await mine(admin.token, 'POST', `/support/tickets/${id}/reply`, { body: 'We are checking' });
    expect(answered.body).toMatchObject({ status: 'ANSWERED' });
    expect(answered.body.messages.map((m: any) => m.author)).toEqual(['SUBSCRIBER', 'STAFF']);

    const back = await mine(token, 'POST', `/app/tickets/${id}/reply`, { body: 'Still slow' });
    expect(back.body.status).toBe('OPEN');
    expect(back.body.messages).toHaveLength(3);

    const closed = await mine(admin.token, 'POST', `/support/tickets/${id}/close`);
    expect(closed.body.status).toBe('CLOSED');
    const refused = await mine(token, 'POST', `/app/tickets/${id}/reply`, { body: 'hello?' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('TICKET_CLOSED');
    expect((await mine(admin.token, 'POST', `/support/tickets/${id}/reopen`)).body.status).toBe('OPEN');
    expect(await t.db.auditLog.count({ where: { tenantId: tenant.id, action: { startsWith: 'ticket.' } } })).toBe(3);
  });

  it('a customer sees only their own tickets, and another provider\'s staff see none of them', async () => {
    const a = await make();
    const b = await make();
    const ta = await signIn(a.username);
    const tb = await signIn(b.username);
    const opened = await mine(ta, 'POST', '/app/tickets', { subject: 'Mine', body: 'x' });
    expect((await mine(tb, 'GET', `/app/tickets/${opened.body.id}`)).status).toBe(404);
    expect((await mine(tb, 'GET', '/app/tickets')).body.items).toHaveLength(0);
    expect((await mine(tb, 'POST', `/app/tickets/${opened.body.id}/reply`, { body: 'hi' })).status).toBe(404);
    expect((await mine(otherAdmin.token, 'GET', `/support/tickets/${opened.body.id}`)).status).toBe(404);
    expect((await mine(otherAdmin.token, 'GET', '/support/tickets')).body.items).toHaveLength(0);
    expect((await t.call('GET', '/app/tickets')).status).toBe(401);
  });

  it('limits how many tickets one customer can have open, and lets them close one', async () => {
    const s = await make();
    const token = await signIn(s.username);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await mine(token, 'POST', '/app/tickets', { subject: `t${i}`, body: 'x' })).body.id);
    const sixth = await mine(token, 'POST', '/app/tickets', { subject: 'one more', body: 'x' });
    expect(sixth.status).toBe(409);
    expect(sixth.body.code).toBe('TOO_MANY_OPEN_TICKETS');
    expect((await mine(token, 'POST', `/app/tickets/${ids[0]}/close`)).body.status).toBe('CLOSED');
    expect((await mine(token, 'POST', '/app/tickets', { subject: 'now ok', body: 'x' })).status).toBe(201);
    expect((await mine(token, 'POST', '/app/tickets', { subject: '', body: 'x' })).status).toBe(400);
  });

  it('staff keep a FAQ that customers read, active entries only and in order', async () => {
    const q2 = await mine(admin.token, 'POST', '/faq', { question: 'How do I renew?', answer: 'Pay at the shop', sortOrder: 2 });
    expect(q2.status).toBe(201);
    await mine(admin.token, 'POST', '/faq', { question: 'Opening hours?', answer: '9 to 5', sortOrder: 1 });
    const hidden = await mine(admin.token, 'POST', '/faq', { question: 'Secret', answer: 'no', isActive: false });
    const token = await signIn((await make()).username);
    const faq = await mine(token, 'GET', '/app/faq');
    expect(faq.body.map((f: any) => f.question)).toEqual(['Opening hours?', 'How do I renew?']);
    expect((await mine(admin.token, 'GET', '/faq')).body).toHaveLength(3);
    expect((await mine(admin.token, 'PATCH', `/faq/${hidden.body.id}`, { isActive: true })).body.isActive).toBe(true);
    expect((await mine(otherAdmin.token, 'PATCH', `/faq/${q2.body.id}`, { answer: 'hacked' })).status).toBe(404);
    expect((await mine(admin.token, 'DELETE', `/faq/${hidden.body.id}`)).body).toEqual({ deleted: true });
    const r = await t.reseller({ tenantId: tenant.id, balance: '1' });
    expect((await mine(r.token, 'GET', '/faq')).status).toBe(403);
    expect((await mine(r.token, 'GET', '/support/tickets')).status).toBe(403);
  });
});
