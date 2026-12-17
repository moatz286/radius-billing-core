import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SecretBox } from '@app/crypto';
import { queueReminders, sendPendingMessages } from '@app/messaging';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

const DAY = 86_400_000;

describe.skipIf(!TEST_DB_URL)('customer reminders', () => {
  let t: TestApp;
  let tenant: { id: string };
  let admin: { id: string; token: string };
  let owner: { token: string };
  let plan: any;
  let gateway: Server;
  let gatewayUrl: string;
  let mode: 'ok' | 'fail' = 'ok';
  const received: { auth: string | undefined; body: any }[] = [];
  const box = new SecretBox(Buffer.alloc(32, 9).toString('base64'));
  let n = 0;

  beforeAll(async () => {
    t = await startTestApp('radius_api_reminders_test');
    tenant = await t.tenant('reminders');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    owner = await t.user({ role: 'SUPER_ADMIN' });
    plan = await t.plan(admin.token, { code: 'RM1', name: 'Home 10', price: '1000', validitySeconds: 30 * 86_400 });
    gateway = createServer((req, res) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => {
        received.push({ auth: req.headers.authorization, body: JSON.parse(data) });
        res.statusCode = mode === 'ok' ? 200 : 500;
        res.end(mode === 'ok' ? JSON.stringify({ id: `gw-${received.length}` }) : 'gateway down');
      });
    });
    await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
    gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/send`;
  }, 180_000);
  afterAll(async () => {
    gateway?.close();
    await t?.close();
  });

  const sub = (o: Record<string, unknown>) =>
    t.db.subscriber.create({ data: { tenantId: tenant.id, planId: plan.id, username: `rm${++n}${Date.now() % 100000}`, fullName: `Customer ${n}`, status: 'ACTIVE', phone: '0912345678', ...o } as never });
  const patch = (body: Record<string, unknown>, token = owner.token) => t.call('PATCH', '/settings/reminders', { token, body: { tenantId: tenant.id, ...body } });
  const logs = (q = '') => t.call('GET', `/messages${q}`, { token: admin.token });
  const bodiesTo = (id: string) => t.db.messageLog.findMany({ where: { tenantId: tenant.id, subscriberId: id } });

  it('is for administrators only, and cannot be switched on before a gateway is set', async () => {
    const r = await t.reseller({ tenantId: tenant.id });
    expect((await t.call('GET', '/settings/reminders', { token: r.token })).status).toBe(403);
    expect((await t.call('GET', '/messages', { token: r.token })).status).toBe(403);
    const early = await patch({ enabled: true });
    expect(early.status).toBe(400);
    const fresh = (await t.call('GET', '/settings/reminders', { token: admin.token })).body;
    expect(fresh).toMatchObject({ enabled: false, provider: null, ready: false, countryCode: '249' });
    expect(fresh.defaultTemplates.expirySoon).toContain('{expiry}');
  });

  it('stores the gateway secret encrypted and never returns it', async () => {
    const res = await patch({ provider: 'webhook', webhook: { url: gatewayUrl, secret: 'sekret-token' } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ provider: 'webhook', ready: true, webhook: { url: gatewayUrl, secretSet: true } });
    expect(JSON.stringify(res.body)).not.toContain('sekret-token');
    const stored = JSON.stringify((await t.db.tenant.findUniqueOrThrow({ where: { id: tenant.id } })).settings);
    expect(stored).not.toContain('sekret-token');
    const audit = await t.db.auditLog.findFirstOrThrow({ where: { tenantId: tenant.id, action: 'tenant.reminder-settings' }, orderBy: { createdAt: 'desc' } });
    expect(JSON.stringify(audit.meta)).not.toContain('sekret-token');
    expect((await patch({ webhook: { url: 'ftp://x' } })).status).toBe(400);
  });

  it('sends a test message through the gateway and logs it', async () => {
    const res = await t.call('POST', '/settings/reminders/test', { token: owner.token, body: { tenantId: tenant.id, phone: '0912345678', text: 'hello from test' } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ kind: 'TEST', status: 'SENT', phone: '+249912345678', body: 'hello from test' });
    expect(received.at(-1)).toMatchObject({ auth: 'Bearer sekret-token', body: { to: '+249912345678', text: 'hello from test', kind: 'TEST' } });
    const bad = await t.call('POST', '/settings/reminders/test', { token: owner.token, body: { tenantId: tenant.id, phone: '12' } });
    expect(bad.status).toBe(400);
  });

  it('queues each reminder once, for the right customers, and sends them', async () => {
    expect((await patch({ enabled: true })).status).toBe(200);
    const now = new Date();
    const soon = await sub({ expiresAt: new Date(now.getTime() + 2 * DAY) });
    const far = await sub({ expiresAt: new Date(now.getTime() + 10 * DAY) });
    const auto = await sub({ expiresAt: new Date(now.getTime() + DAY), autoRenew: true });
    const noPhone = await sub({ expiresAt: new Date(now.getTime() + DAY), phone: null });
    const badPhone = await sub({ expiresAt: new Date(now.getTime() + DAY), phone: '12' });
    await sub({ status: 'EXPIRED', expiresAt: new Date(now.getTime() - 6 * 3_600_000) });
    const longExpired = await sub({ status: 'EXPIRED', expiresAt: new Date(now.getTime() - 10 * DAY) });
    const debtor = await sub({ status: 'DISABLED', disabledReason: 'DEBT', balance: '-250', debtSince: new Date(now.getTime() - 5 * DAY) });
    const before = received.length;

    const q = await queueReminders(t.db);
    expect(q.queued).toBe(4); // soon, badPhone (recorded as unsendable), justExpired, debtor
    for (const s of [far, auto, noPhone, longExpired]) expect(await bodiesTo(s.id)).toHaveLength(0);
    expect((await bodiesTo(badPhone.id))[0]).toMatchObject({ status: 'SKIPPED', error: expect.stringContaining('not a valid') });

    const sent = await sendPendingMessages(t.db, { box });
    expect(sent).toMatchObject({ sent: 3, failed: 0, retrying: 0 });
    expect(received.length - before).toBe(3);
    const soonMsg = (await bodiesTo(soon.id))[0]!;
    expect(soonMsg).toMatchObject({ kind: 'EXPIRY_SOON', status: 'SENT', phone: '+249912345678' });
    expect(soonMsg.body).toContain(soon.fullName);
    expect(soonMsg.body).toContain('Home 10');
    expect((await bodiesTo(debtor.id))[0]!.body).toContain('250.00');

    // Running again changes nothing: a reminder goes out once per period.
    expect((await queueReminders(t.db)).queued).toBe(0);
    expect(await sendPendingMessages(t.db, { box })).toMatchObject({ sent: 0 });
    // A renewal is a new period, so it earns a new reminder.
    await t.db.subscriber.update({ where: { id: soon.id }, data: { expiresAt: new Date(now.getTime() + 2.5 * DAY) } });
    expect((await queueReminders(t.db)).queued).toBe(1);
    await sendPendingMessages(t.db, { box });
  });

  it('retries a failing gateway after a wait, and gives up after three tries until an administrator retries', async () => {
    const s = await sub({ expiresAt: new Date(Date.now() + DAY) });
    mode = 'fail';
    await queueReminders(t.db);
    const t0 = new Date();
    expect(await sendPendingMessages(t.db, { box, now: t0 })).toMatchObject({ sent: 0, retrying: 1 });
    let row = (await bodiesTo(s.id))[0]!;
    expect(row).toMatchObject({ status: 'PENDING', attempts: 1, error: expect.stringContaining('500') });
    // Not before the wait is over.
    expect(await sendPendingMessages(t.db, { box, now: new Date(t0.getTime() + 60_000) })).toMatchObject({ retrying: 0, sent: 0 });
    expect(await sendPendingMessages(t.db, { box, now: new Date(t0.getTime() + 6 * 60_000) })).toMatchObject({ retrying: 1 });
    expect(await sendPendingMessages(t.db, { box, now: new Date(t0.getTime() + 60 * 60_000) })).toMatchObject({ failed: 1 });
    row = (await bodiesTo(s.id))[0]!;
    expect(row).toMatchObject({ status: 'FAILED', attempts: 3 });

    mode = 'ok';
    const failed = (await logs(`?status=FAILED&subscriberId=${s.id}`)).body;
    expect(failed.items).toHaveLength(1);
    const retried = await t.call('POST', `/messages/${row.id}/retry`, { token: admin.token });
    expect(retried.status).toBe(200);
    expect(retried.body.status).toBe('PENDING');
    expect(await sendPendingMessages(t.db, { box })).toMatchObject({ sent: 1 });
    expect((await t.call('POST', `/messages/${row.id}/retry`, { token: admin.token })).status).toBe(404); // not failed any more
  });

  it('lists the log, filtered and paged', async () => {
    const all = (await logs('?limit=2')).body;
    expect(all.items).toHaveLength(2);
    expect(all.nextCursor).toBeTruthy();
    const next = (await logs(`?limit=2&cursor=${all.nextCursor}`)).body;
    expect(next.items[0].id).not.toBe(all.items[0].id);
    const tests = (await logs('?kind=TEST&status=SENT')).body.items;
    expect(tests.length).toBeGreaterThan(0);
    expect(tests.every((m: any) => m.kind === 'TEST')).toBe(true);
  });

  it('does nothing while switched off, and a message queued earlier is skipped, not sent', async () => {
    const s = await sub({ expiresAt: new Date(Date.now() + DAY) });
    await queueReminders(t.db);
    expect((await patch({ enabled: false })).status).toBe(200);
    const before = received.length;
    expect(await sendPendingMessages(t.db, { box })).toMatchObject({ sent: 0, skipped: 1 });
    expect(received.length).toBe(before);
    expect((await bodiesTo(s.id))[0]).toMatchObject({ status: 'SKIPPED' });
    const s2 = await sub({ expiresAt: new Date(Date.now() + DAY) });
    expect((await queueReminders(t.db)).queued).toBe(0);
    expect(await bodiesTo(s2.id)).toHaveLength(0);
  });

  it('honours a trigger that is off and a custom text', async () => {
    await patch({ enabled: true, triggers: { expirySoon: { enabled: false } }, templates: { expired: 'Hi {name}, {username} ended {expiry}' } });
    const a = await sub({ expiresAt: new Date(Date.now() + DAY) });
    const e = await sub({ status: 'EXPIRED', expiresAt: new Date(Date.now() - 3_600_000) });
    await queueReminders(t.db);
    expect(await bodiesTo(a.id)).toHaveLength(0);
    expect((await bodiesTo(e.id))[0]!.body).toBe(`Hi ${e.fullName}, ${e.username} ended ${new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 10)}`);
    const back = await patch({ templates: { expired: null } });
    expect(back.body.templates).toEqual({});
  });

  describe('card delivery', () => {
    let codes: string[];
    let reseller: { token: string; id: string };
    beforeAll(async () => {
      await patch({ enabled: false, provider: 'webhook', webhook: { url: gatewayUrl, secret: null } });
      reseller = await t.reseller({ tenantId: tenant.id, balance: '100000' });
      codes = (await t.call('POST', '/voucher-batches', { token: admin.token, body: { planId: plan.id, quantity: 3 } })).body.codes;
    });

    it('sends the card at once, even with reminders switched off, and keeps the code hidden in the log', async () => {
      mode = 'ok';
      const before = received.length;
      const r = await t.call('POST', '/vouchers/send', { token: admin.token, body: { codes: [codes[0], codes[1]], phone: '0912345678' } });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ kind: 'CARD', status: 'SENT', phone: '+249912345678' });
      expect(received.length).toBe(before + 1);
      const sent = received.at(-1)!.body;
      expect(sent).toMatchObject({ to: '+249912345678', kind: 'CARD' });
      expect(sent.text).toContain(codes[0]);
      expect(sent.text).toContain(codes[1]);
      expect(JSON.stringify(r.body)).not.toContain(codes[0]);
      const list = (await logs('?kind=CARD')).body.items[0];
      expect(JSON.stringify(list)).not.toContain(codes[0]);
      expect(await t.db.auditLog.count({ where: { tenantId: tenant.id, action: 'voucher.send' } })).toBe(1);
    });

    it('a failing gateway leaves the card waiting for the worker to retry', async () => {
      mode = 'fail';
      const r = await t.call('POST', '/vouchers/send', { token: admin.token, body: { codes: [codes[2]], phone: '0912345678' } });
      expect(r.body).toMatchObject({ status: 'PENDING', attempts: 1 });
      expect(r.body.error).toContain('500');
      mode = 'ok';
    });

    it('refuses unknown, unusable and foreign cards, a bad number, and a missing gateway', async () => {
      expect((await t.call('POST', '/vouchers/send', { token: admin.token, body: { codes: ['NOPE-0000'], phone: '0912345678' } })).status).toBe(404);
      expect((await t.call('POST', '/vouchers/send', { token: admin.token, body: { codes: [codes[0]], phone: '12' } })).status).toBe(400);
      expect((await t.call('POST', '/vouchers/send', { token: admin.token, body: { codes: [codes[0], codes[0]], phone: '0912345678' } })).status).toBe(400);
      // a reseller does not see the admin's cards
      expect((await t.call('POST', '/vouchers/send', { token: reseller.token, body: { codes: [codes[0]], phone: '0912345678' } })).status).toBe(404);
      await t.call('POST', `/vouchers/${codes[0]}/disable`, { token: admin.token });
      expect((await t.call('POST', '/vouchers/send', { token: admin.token, body: { codes: [codes[0]], phone: '0912345678' } })).status).toBe(400);
      await patch({ provider: null });
      expect((await t.call('POST', '/vouchers/send', { token: admin.token, body: { codes: [codes[1]], phone: '0912345678' } })).status).toBe(400);
    });

    it('uses the provider\'s own card text', async () => {
      await patch({ provider: 'webhook', webhook: { url: gatewayUrl }, cardTemplate: 'Code {code} for {plan}' });
      const r = await t.call('POST', '/vouchers/send', { token: admin.token, body: { codes: [codes[1]], phone: '0912345678' } });
      expect(r.body.status).toBe('SENT');
      expect(received.at(-1)!.body.text).toBe(`Code ${codes[1]} for Home 10`);
      expect((await patch({ cardTemplate: null })).body.cardTemplate).toBeNull();
    });
  });

  describe('telegram settings', () => {
    const tg = (body: Record<string, unknown>, token = owner.token) => t.call('PATCH', '/settings/telegram', { token, body: { tenantId: tenant.id, ...body } });
    it('is set by the owner, read by the admin, and never shows the token', async () => {
      expect((await t.call('GET', '/settings/telegram', { token: admin.token })).body).toMatchObject({ enabled: false, ready: false, tokenSet: false });
      expect((await tg({ enabled: true })).status).toBe(400);
      expect((await tg({ botToken: 'nonsense' })).status).toBe(400);
      expect((await tg({ chatId: 'bad chat' })).status).toBe(400);
      expect((await tg({ chatId: '-100123' }, admin.token)).status).toBe(403);
      const ok = await tg({ botToken: '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0', chatId: '-100123', enabled: true, events: { receipt: false } });
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ enabled: true, ready: true, tokenSet: true, chatId: '-100123', events: { ticket: true, receipt: false } });
      expect(JSON.stringify(ok.body)).not.toContain('AAHdq');
      expect(JSON.stringify((await t.db.tenant.findUniqueOrThrow({ where: { id: tenant.id } })).settings)).not.toContain('AAHdq');
      expect((await tg({ botToken: null, enabled: false })).body).toMatchObject({ ready: false, tokenSet: false });
    });
  });
});

