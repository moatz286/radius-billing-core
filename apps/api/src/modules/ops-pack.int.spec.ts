import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

const WG = (n: number) => `${String(n).padStart(43, 'K')}=`;
const DAY = 86_400_000;

describe.skipIf(!TEST_DB_URL)('expenses, card history, extensions, hotspot, store, monitoring', () => {
  let t: TestApp;
  let tenant: { id: string; slug: string };
  let other: { id: string };
  let admin: { id: string; token: string };
  let otherAdmin: { token: string };
  let owner: { token: string };
  let reseller: { token: string };
  let plan: any;
  let n = 0;
  const key = () => `ops-key-${++n}-${Date.now()}`;
  const call = (method: string, path: string, token: string, body?: unknown) => t.call(method, path, { token, body });

  beforeAll(async () => {
    t = await startTestApp('radius_api_ops_pack_test');
    tenant = await t.tenant('ops-a');
    other = await t.tenant('ops-b');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    otherAdmin = await t.user({ role: 'TENANT_ADMIN', tenantId: other.id });
    owner = await t.user({ role: 'SUPER_ADMIN' });
    reseller = await t.reseller({ tenantId: tenant.id, balance: '100000' });
    plan = await t.plan(admin.token, { code: 'OPS', price: '1000', validitySeconds: 30 * 86_400 });
    process.env.WINBOX_PUBLIC_HOST = 'hub.example.com';
  }, 180_000);
  afterAll(() => {
    delete process.env.WINBOX_PUBLIC_HOST;
    return t?.close();
  });

  describe('expenses and the financial report', () => {
    it('records, lists with a total, edits and deletes; refuses a seller and another provider', async () => {
      const a = await call('POST', '/expenses', admin.token, { category: 'Rent', amount: '300.50', note: 'December', spentOn: '2026-12-01' });
      expect(a.status).toBe(201);
      expect(a.body).toMatchObject({ category: 'Rent', amount: '300.50', spentOn: '2026-12-01' });
      await call('POST', '/expenses', admin.token, { category: 'Bandwidth', amount: 700, spentOn: '2026-12-02' });
      expect((await call('POST', '/expenses', admin.token, { category: 'X', amount: 0 })).status).toBe(400);
      const list = await call('GET', '/expenses?from=2026-12-01&to=2026-12-31', admin.token);
      expect(list.body.total).toBe('1000.50');
      expect(list.body.items.map((e: any) => e.category)).toEqual(['Bandwidth', 'Rent']);
      expect((await call('GET', '/expenses?category=Rent', admin.token)).body.total).toBe('300.50');
      expect((await call('PATCH', `/expenses/${a.body.id}`, admin.token, { amount: '310', note: null })).body).toMatchObject({ amount: '310.00', note: null });
      expect((await call('GET', '/expenses', reseller.token)).status).toBe(403);
      expect((await call('GET', '/expenses', otherAdmin.token)).body.items).toEqual([]);
      expect((await call('DELETE', `/expenses/${a.body.id}`, otherAdmin.token)).status).toBe(404);
      expect((await call('DELETE', `/expenses/${a.body.id}`, admin.token)).body).toEqual({ deleted: true });
    });

    it('sets takings against expenses per day', async () => {
      const sell = await t.call('POST', '/subscribers', { token: admin.token, headers: { 'idempotency-key': key() }, body: { username: `fin${n}x`, fullName: 'Fin', planId: plan.id } });
      expect(sell.status).toBe(201);
      const today = new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 10);
      await call('POST', '/expenses', admin.token, { category: 'Power', amount: '400', spentOn: today });
      const r = (await call('GET', `/reports/financial?from=${today}&to=${today}`, admin.token)).body;
      expect(r.totals).toMatchObject({ revenue: '1000.00', expenses: '400.00', net: '600.00' });
      expect(r.days).toEqual([{ day: today, revenue: '1000.00', expenses: '400.00', net: '600.00' }]);
      expect(r.expensesByCategory).toEqual([{ category: 'Power', count: 1, total: '400.00' }]);
      expect((await call('GET', `/reports/financial?from=${today}&to=${today}`, reseller.token)).status).toBe(403);
    });
  });

  describe('card views, deletion and the activity log', () => {
    let codes: string[];
    beforeAll(async () => {
      const b = await call('POST', '/voucher-batches', admin.token, { planId: plan.id, quantity: 6 });
      expect(b.status).toBe(201);
      codes = b.body.codes;
    });

    it('lists sold, expired and deleted views and hides deleted cards elsewhere', async () => {
      await t.db.voucher.update({ where: { username: codes[0] }, data: { soldAt: new Date() } });
      expect((await call('GET', '/vouchers?view=sold', admin.token)).body.items.map((v: any) => v.code)).toEqual([codes[0]]);
      await t.db.voucher.updateMany({ where: { username: { in: [codes[1], codes[2]] } }, data: { status: 'EXPIRED' } });
      expect((await call('GET', '/vouchers?view=expired', admin.token)).body.items).toHaveLength(2);
    });

    it('deletes by code, skipping live and sold cards, and removes the login', async () => {
      await t.db.voucher.update({ where: { username: codes[3] }, data: { status: 'ACTIVE', activatedAt: new Date() } });
      const res = await call('POST', '/vouchers/delete', admin.token, { codes: [codes[4], codes[3], codes[0], 'NOSUCHCODE1'] });
      expect(res.status).toBe(201);
      expect(res.body.deleted).toBe(1);
      expect(res.body.skipped).toEqual(expect.arrayContaining([{ code: codes[3], reason: 'in use' }, { code: codes[0], reason: 'sold, not used yet' }, { code: 'NOSUCHCODE1', reason: 'not found' }]));
      expect(await t.db.radcheck.count({ where: { username: codes[4] } })).toBe(0);
      expect((await call('GET', '/vouchers?view=deleted', admin.token)).body.items.map((v: any) => v.code)).toEqual([codes[4]]);
      expect((await call('GET', '/vouchers', admin.token)).body.items.map((v: any) => v.code)).not.toContain(codes[4]);
      expect((await call('POST', `/vouchers/${codes[4]}/disable`, admin.token)).status).toBe(404);
      expect((await call('GET', '/reports/summary?', admin.token)).status).toBe(200);
    });

    it('deletes every expired card, optionally only the old ones; a seller and another provider cannot', async () => {
      await t.db.voucher.update({ where: { username: codes[1] }, data: { expiresAt: new Date(Date.now() - DAY) } });
      await t.db.voucher.update({ where: { username: codes[2] }, data: { expiresAt: new Date(Date.now() - 10 * DAY) } });
      expect((await call('POST', '/vouchers/delete', admin.token, { expired: true, olderThanDays: 5 })).body.deleted).toBe(1); // only the one that ended 10 days ago
      const all = await call('POST', '/vouchers/delete', admin.token, { expired: true });
      expect(all.body).toMatchObject({ deleted: 1, more: false });
      expect((await call('POST', '/vouchers/delete', admin.token, { expired: true })).body.deleted).toBe(0);
      expect((await call('POST', '/vouchers/delete', admin.token, { codes: ['ABCDEFGH'], expired: true })).status).toBe(400);
      expect((await call('POST', '/vouchers/delete', reseller.token, { expired: true })).status).toBe(403);
      expect((await call('POST', '/vouchers/delete', otherAdmin.token, { codes: [codes[5]] })).body).toMatchObject({ deleted: 0 });
    });

    it('shows who did it in the activity log, filtered and paged', async () => {
      const log = await call('GET', '/audit-logs?action=voucher', admin.token);
      expect(log.status).toBe(200);
      const actions = log.body.items.map((i: any) => i.action);
      expect(actions).toContain('voucher.delete');
      expect(actions).toContain('voucher-batch.create');
      expect(log.body.items[0]).toMatchObject({ actor: admin.id, actorEmail: expect.any(String) });
      const batchOnly = await call('GET', '/audit-logs?entity=VoucherBatch&limit=1', admin.token);
      expect(batchOnly.body.items).toHaveLength(1);
      expect((await call('GET', '/audit-logs', otherAdmin.token)).body.items.every((i: any) => i.action !== 'voucher.delete')).toBe(true);
      expect((await call('GET', '/audit-logs', reseller.token)).status).toBe(403);
    });
  });

  describe('temporary extensions', () => {
    const subscriber = async () => (await t.call('POST', '/subscribers', { token: admin.token, headers: { 'idempotency-key': key() }, body: { username: `ext${++n}x${Date.now() % 10000}`, fullName: 'Ext', planId: plan.id } })).body.subscriber;
    const expiry = async (id: string) => (await t.db.subscriber.findUniqueOrThrow({ where: { id } })).expiresAt!.getTime();

    it('opens the account for the days given and counts the renewal from the real end', async () => {
      const s = await subscriber();
      const end = await expiry(s.id);
      await t.db.subscriber.update({ where: { id: s.id }, data: { expiresAt: new Date(Date.now() - DAY), status: 'EXPIRED' } });
      const real = await expiry(s.id);
      const g = await call('POST', `/subscribers/${s.id}/extensions`, admin.token, { days: 5, reason: 'pays tomorrow' });
      expect(g.status).toBe(201);
      expect(g.body).toMatchObject({ status: 'ACTIVE', reason: 'pays tomorrow', username: s.username });
      expect(Math.abs((await expiry(s.id)) - (Date.now() + 5 * DAY))).toBeLessThan(5_000);
      expect((await t.db.subscriber.findUniqueOrThrow({ where: { id: s.id } })).status).toBe('ACTIVE');
      expect((await call('POST', `/subscribers/${s.id}/extensions`, admin.token, { days: 2 })).status).toBe(409);
      expect((await call('POST', `/subscribers/${s.id}/extensions`, admin.token, { days: 31 })).status).toBe(400);

      const r = await t.call('POST', `/subscribers/${s.id}/renew`, { token: admin.token, headers: { 'idempotency-key': key() }, body: {} });
      expect(r.status).toBe(201);
      // The paid end had passed, so the new period starts now: not stacked on the 5 free days.
      expect(Math.abs((await expiry(s.id)) - (Date.now() + 30 * DAY))).toBeLessThan(5_000);
      const log = await call('GET', `/subscriber-extensions?subscriberId=${s.id}`, admin.token);
      expect(log.body.items.map((e: any) => e.status)).toEqual(['SETTLED']);
      expect(real).toBeLessThan(end);
    });

    it('cancels an extension and restores the paid end; ended ones read as ended', async () => {
      const s = await subscriber();
      const paid = await expiry(s.id);
      const g = (await call('POST', `/subscribers/${s.id}/extensions`, admin.token, { days: 3 })).body;
      expect(await expiry(s.id)).toBe(paid + 3 * DAY);
      const c = await call('POST', `/subscribers/${s.id}/extensions/${g.id}/cancel`, admin.token);
      expect(c.body.status).toBe('CANCELLED');
      expect(await expiry(s.id)).toBe(paid);
      expect((await call('POST', `/subscribers/${s.id}/extensions/${g.id}/cancel`, admin.token)).status).toBe(409);

      const g2 = (await call('POST', `/subscribers/${s.id}/extensions`, admin.token, { days: 1 })).body;
      await t.db.subscriberExtension.update({ where: { id: g2.id }, data: { extendedUntil: new Date(Date.now() - 1000) } });
      expect((await call('GET', `/subscriber-extensions?subscriberId=${s.id}&status=ENDED`, admin.token)).body.items.map((e: any) => e.id)).toEqual([g2.id]);
      expect((await call('POST', `/subscribers/${s.id}/extensions`, admin.token, { days: 1 })).status).toBe(201); // the lapsed one does not block
    });

    it('refuses a disabled subscriber, another provider and a seller', async () => {
      const s = await subscriber();
      await call('POST', `/subscribers/${s.id}/disable`, admin.token, {});
      expect((await call('POST', `/subscribers/${s.id}/extensions`, admin.token, { days: 2 })).status).toBe(409);
      expect((await call('POST', `/subscribers/${s.id}/extensions`, otherAdmin.token, { days: 2 })).status).toBe(404);
      expect((await call('POST', `/subscribers/${s.id}/extensions`, reseller.token, { days: 2 })).status).toBe(403);
    });
  });

  describe('hotspot page and announcements', () => {
    it('is set by the owner, read by the provider, and refuses bad values', async () => {
      const set = await call('PATCH', '/settings/hotspot', owner.token, { tenantId: tenant.id, title: 'Net <b>One</b>', primaryColor: '#112233', walledGarden: ['Pay.Example.com', 'pay.example.com', '*.cdn.example.com'] });
      expect(set.body).toMatchObject({ title: 'Net <b>One</b>', primaryColor: '#112233', walledGarden: ['pay.example.com', '*.cdn.example.com'] });
      expect((await call('GET', '/settings/hotspot', admin.token)).body.primaryColor).toBe('#112233');
      expect((await call('PATCH', '/settings/hotspot', admin.token, { title: 'x' })).status).toBe(403);
      expect((await call('PATCH', '/settings/hotspot', owner.token, { tenantId: tenant.id, walledGarden: ['not a host'] })).status).toBe(400);
      expect((await call('PATCH', '/settings/hotspot', owner.token, { tenantId: tenant.id, logoUrl: 'http://x.example.com/a.png' })).status).toBe(400);
      expect((await call('GET', '/settings/hotspot', otherAdmin.token)).body.title).toBe('');
    });

    it('gives the router script for the walled garden', async () => {
      const res = await t.download('/settings/hotspot/walled-garden.rsc', { token: admin.token });
      const text = res.data.toString();
      expect(res.type).toContain('text/plain');
      expect(text).toContain('/ip hotspot walled-garden add dst-host="pay.example.com" comment="radius-billing"');
      expect(text).toContain('dst-host="*.cdn.example.com"');
    });

    it('manages announcements and shows only the live ones, escaped, on the public page', async () => {
      const live = (await call('POST', '/hotspot-announcements', admin.token, { title: 'Maintenance', body: 'Friday <script>alert(1)</script>' })).body;
      expect(live).toMatchObject({ live: true });
      await call('POST', '/hotspot-announcements', admin.token, { title: 'Old', body: 'gone', endsAt: new Date(Date.now() - 1000).toISOString() });
      await call('POST', '/hotspot-announcements', admin.token, { title: 'Soon', body: 'later', startsAt: new Date(Date.now() + DAY).toISOString() });
      expect((await call('POST', '/hotspot-announcements', admin.token, { title: 'Bad', body: 'x', startsAt: '2026-12-10', endsAt: '2026-12-09' })).status).toBe(400);
      expect((await call('GET', '/hotspot-announcements', admin.token)).body).toHaveLength(3);
      const pub = await t.call('GET', `/portal/${tenant.slug}/hotspot`);
      expect(pub.status).toBe(200);
      expect(pub.body.notices.map((x: any) => x.title)).toEqual(['Maintenance']);
      expect(pub.body.walledGarden).toBeUndefined();
      const html = (await t.download(`/portal/${tenant.slug}/hotspot/login.html`)).data.toString();
      expect(html).toContain('$(link-login-only)');
      expect(html).toContain('Net &lt;b&gt;One&lt;/b&gt;');
      expect(html).toContain('Friday &lt;script&gt;');
      expect(html).not.toContain('<script>alert');
      expect((await t.call('GET', '/portal/no-such-provider/hotspot')).status).toBe(404);
      expect((await call('PATCH', `/hotspot-announcements/${live.id}`, admin.token, { isActive: false })).body.live).toBe(false);
      expect((await t.call('GET', `/portal/${tenant.slug}/hotspot`)).body.notices).toEqual([]);
      expect((await call('DELETE', `/hotspot-announcements/${live.id}`, otherAdmin.token)).status).toBe(404);
      expect((await call('DELETE', `/hotspot-announcements/${live.id}`, admin.token)).body).toEqual({ deleted: true });
    });
  });

  describe('public store, widget and POS catalog', () => {
    it('is closed until the owner opens it, then shows branded plans and nothing private', async () => {
      expect((await t.call('GET', `/store/${tenant.slug}`)).status).toBe(404);
      const other2 = await t.plan(admin.token, { code: 'OPS2', price: '2500', validitySeconds: 30 * 86_400 });
      const set = await call('PATCH', '/settings/storefront', owner.token, { tenantId: tenant.id, enabled: true, title: 'Net One Store', whatsapp: '+249 912 345 678', planIds: [other2.id] });
      expect(set.body).toMatchObject({ enabled: true, planIds: [other2.id] });
      expect((await call('PATCH', '/settings/storefront', owner.token, { tenantId: tenant.id, planIds: [crypto.randomUUID()] })).status).toBe(404);
      expect((await call('PATCH', '/settings/storefront', admin.token, { enabled: false })).status).toBe(403);
      const store = await t.call('GET', `/store/${tenant.slug}`);
      expect(store.status).toBe(200);
      expect(store.body).toMatchObject({ title: 'Net One Store', whatsapp: '+249 912 345 678', acceptingPayments: false });
      expect(store.body.plans.map((p: any) => p.code)).toEqual(['OPS2']);
      const raw = await t.download(`/store/${tenant.slug}`);
      expect(raw.headers.get('access-control-allow-origin')).toBe('*');
      const js = await t.download(`/store/${tenant.slug}/widget.js`);
      expect(js.type).toContain('javascript');
      expect(js.data.toString()).toContain(`"${tenant.slug}"`);
      expect((await t.call('GET', '/store/other-nobody')).status).toBe(404);
    });

    it('gives a seller their cost price', async () => {
      await t.db.reseller.update({ where: { id: (await t.db.reseller.findFirstOrThrow({ where: { tenantId: tenant.id } })).id }, data: { discountPct: '10' } });
      const r = await call('GET', '/pos/catalog', reseller.token);
      expect(r.body.discountPct).toBe('10.00');
      expect(r.body.plans.find((p: any) => p.code === 'OPS')).toMatchObject({ price: '1000.00', cost: '900.00' });
      expect((await call('GET', '/pos/catalog', admin.token)).body.plans.find((p: any) => p.code === 'OPS').cost).toBe('1000.00');
    });
  });

  describe('device monitoring, VPN and network usage', () => {
    let dev: any;
    beforeAll(async () => {
      dev = (await call('POST', '/nas', admin.token, { shortname: 'Mon 1', tunnelIp: '10.200.77.2', wgPublicKey: WG(501) })).body;
    });

    it('summarises probe history', async () => {
      const at = (min: number) => new Date(Date.now() - min * 60_000);
      await t.db.nasProbeSample.createMany({
        data: [
          { nasId: dev.id, at: at(50), ok: true, cpuLoad: 10, uptimeSeconds: 5000 },
          { nasId: dev.id, at: at(40), ok: true, cpuLoad: 30, uptimeSeconds: 5600 },
          { nasId: dev.id, at: at(30), ok: true, cpuLoad: 20, uptimeSeconds: 30 }, // rebooted
          { nasId: dev.id, at: at(20), ok: false, error: 'timeout' },
          { nasId: dev.id, at: at(10), ok: false, error: 'timeout' },
        ],
      });
      const m = (await call('GET', `/nas/${dev.id}/monitor?hours=1`, admin.token)).body;
      expect(m.summary).toMatchObject({ samples: 5, availabilityPct: 60, avgCpu: 20, maxCpu: 30, consecutiveFailures: 2, reboots: 1, lastError: 'timeout' });
      expect(m.points).toHaveLength(5);
      expect((await call('GET', `/nas/${dev.id}/monitor?hours=1`, otherAdmin.token)).status).toBe(404);
      expect((await call('GET', `/nas/${dev.id}/monitor?hours=0`, admin.token)).status).toBe(400);
    });

    it('reports tunnel state from the hub and tells when the hub is silent', async () => {
      expect((await call('GET', '/monitoring/vpn', admin.token)).body.items.find((i: any) => i.id === dev.id).status).toBe('unknown');
      await t.db.nasDevice.update({ where: { id: dev.id }, data: { wgHandshakeAt: new Date(Date.now() - 60_000), wgRxBytes: 1000n, wgTxBytes: 2000n, wgCheckedAt: new Date() } });
      const v = (await call('GET', '/monitoring/vpn', admin.token)).body;
      expect(v.items.find((i: any) => i.id === dev.id)).toMatchObject({ status: 'connected', rxBytes: 1000, txBytes: 2000 });
      await t.db.nasDevice.update({ where: { id: dev.id }, data: { wgHandshakeAt: new Date(Date.now() - 3_600_000) } });
      expect((await call('GET', '/monitoring/vpn?status=down', admin.token)).body.items.map((i: any) => i.id)).toEqual([dev.id]);
      expect((await call('GET', '/monitoring/vpn', otherAdmin.token)).body.items).toEqual([]);
    });

    it('opens Winbox for a while, on a stable port, for the owner only', async () => {
      expect((await call('PUT', `/nas/${dev.id}/remote-access`, admin.token, { enabled: true })).status).toBe(403);
      const on = await call('PUT', `/nas/${dev.id}/remote-access`, owner.token, { enabled: true, minutes: 30 });
      expect(on.status).toBe(200);
      expect(on.body).toMatchObject({ enabled: true, host: 'hub.example.com' });
      expect(on.body.port).toBeGreaterThanOrEqual(20000);
      expect(on.body.address).toBe(`hub.example.com:${on.body.port}`);
      expect(on.body.remainingSeconds).toBeGreaterThan(1700);
      expect((await call('GET', `/nas/${dev.id}/remote-access`, admin.token)).body.port).toBe(on.body.port);
      const off = await call('PUT', `/nas/${dev.id}/remote-access`, owner.token, { enabled: false });
      expect(off.body).toMatchObject({ enabled: false, port: null, address: null });
      const again = await call('PUT', `/nas/${dev.id}/remote-access`, owner.token, { enabled: true });
      expect(again.body.port).toBe(on.body.port);
      const second = (await call('POST', '/nas', admin.token, { shortname: 'Mon 2', tunnelIp: '10.200.77.3', wgPublicKey: WG(502) })).body;
      const p2 = await call('PUT', `/nas/${second.id}/remote-access`, owner.token, { enabled: true });
      expect(p2.body.port).not.toBe(again.body.port);
      expect((await call('PUT', `/nas/${dev.id}/remote-access`, owner.token, { enabled: true, minutes: 1 })).status).toBe(400);
      delete process.env.WINBOX_PUBLIC_HOST;
      expect((await call('PUT', `/nas/${second.id}/remote-access`, owner.token, { enabled: true })).status).toBe(409);
      process.env.WINBOX_PUBLIC_HOST = 'hub.example.com';
      await t.db.nasDevice.update({ where: { id: dev.id }, data: { winboxUntil: new Date(Date.now() - 1000) } });
      expect((await call('GET', `/nas/${dev.id}/remote-access`, admin.token)).body.enabled).toBe(false); // it switches itself off
    });

    it('totals customer traffic per device and per day', async () => {
      await t.db.$executeRawUnsafe(
        `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctsessiontime, acctinputoctets, acctoutputoctets) VALUES ('u1','u1','alice','10.200.77.2'::inet, now() - interval '1 hour', 600, 1000, 9000), ('u2','u2','bob','10.200.77.2'::inet, now() - interval '30 minutes', 300, 500, 4500)`,
      );
      const r = (await call('GET', '/monitoring/network', admin.token)).body;
      expect(r.devices).toEqual([expect.objectContaining({ id: dev.id, sessions: 2, users: 2, seconds: 900, inputOctets: 1500, outputOctets: 13500 })]);
      expect(r.totals).toEqual({ sessions: 2, inputOctets: 1500, outputOctets: 13500 });
      expect(r.days.reduce((s: number, d: any) => s + d.sessions, 0)).toBe(2);
      expect((await call('GET', '/monitoring/network', otherAdmin.token)).body.devices).toEqual([]);
      expect((await call('GET', '/monitoring/network', reseller.token)).status).toBe(403);
    });
  });

  describe('login log summary', () => {
    it('counts accepted and rejected per day with the worst accounts', async () => {
      await call('POST', '/subscribers', admin.token, undefined);
      const s = (await t.call('POST', '/subscribers', { token: admin.token, headers: { 'idempotency-key': key() }, body: { username: 'logsum1', fullName: 'L', planId: plan.id } })).body.subscriber;
      const ins = (reply: string, who: string) => t.db.$executeRawUnsafe(`INSERT INTO radpostauth (username, pass, reply, calledstationid, authdate) VALUES ($1, NULL, $2, 'Mon 1', now())`, who, reply);
      await ins('Access-Accept', s.username);
      await ins('Access-Reject', s.username);
      await ins('Access-Reject', s.username);
      const r = (await call('GET', '/logs/logins/summary', admin.token)).body;
      expect(r.totals).toEqual({ accepted: 1, rejected: 2 });
      expect(r.topRejectedAccounts).toEqual([{ username: 'logsum1', rejected: 2 }]);
      expect(r.devices).toEqual([{ device: 'Mon 1', accepted: 1, rejected: 2 }]);
      expect((await call('GET', '/logs/logins/summary?from=2026-01-01&to=2026-12-31', admin.token)).status).toBe(400);
      expect((await call('GET', '/logs/logins/summary', otherAdmin.token)).body.totals).toEqual({ accepted: 0, rejected: 0 });
    });
  });
});
