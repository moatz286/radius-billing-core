import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, TEST_PASSWORD, startTestApp, type TestApp } from '../testing/test-app.js';
import { resolveRange } from './reports/reports.service.js';

const WG = (n: number) => `${String(n).padStart(43, 'A')}=`; // 44 base64 characters
let wgCounter = 0;
const nasBody = (o: Record<string, unknown> = {}) => ({ shortname: 'Branch router', tunnelIp: `10.200.1.${++wgCounter + 1}`, wgPublicKey: WG(wgCounter), ...o });

describe('report date ranges', () => {
  const now = new Date('2026-11-26T10:00:00Z');
  it('defaults to the last 30 Khartoum days', () => {
    expect(resolveRange({}, now)).toEqual({ from: '2026-10-28', to: '2026-11-26' });
  });
  it('uses the Khartoum day, which starts at 22:00 UTC the evening before', () => {
    expect(resolveRange({}, new Date('2026-11-26T22:30:00Z')).to).toBe('2026-11-27');
  });
  it('refuses a backwards or enormous range', () => {
    expect(() => resolveRange({ from: '2026-11-10', to: '2026-11-01' }, now)).toThrow('must not be after');
    expect(() => resolveRange({ from: '2024-01-01', to: '2026-11-01' }, now)).toThrow('at most 366');
  });
});

describe.skipIf(!TEST_DB_URL)('tenants, users, devices, sessions and reports', () => {
  let t: TestApp;
  let superAdmin: { token: string };
  let tenantA: { id: string };
  let tenantB: { id: string };
  let adminA: { token: string; id: string };
  let adminB: { token: string };

  beforeAll(async () => {
    t = await startTestApp('radius_api_ops_test');
    superAdmin = await t.user({ role: 'SUPER_ADMIN' });
    tenantA = await t.tenant('alpha');
    tenantB = await t.tenant('beta');
    adminA = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantA.id });
    adminB = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantB.id });
  }, 180_000);
  afterAll(() => t?.close());

  describe('tenants', () => {
    const body = { slug: 'new-isp', name: 'New ISP', admin: { email: 'owner@newisp.test', password: 'a-long-enough-password' } };

    it('onboards a provider with its first administrator, who can sign in', async () => {
      const res = await t.call('POST', '/tenants', { token: superAdmin.token, body });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ slug: 'new-isp', name: 'New ISP', currency: 'SDG', status: 'ACTIVE' });
      const login = await t.call('POST', '/auth/login', { body: body.admin });
      expect(login.body.user).toMatchObject({ role: 'TENANT_ADMIN', tenantId: res.body.id });
      expect(await t.db.auditLog.count({ where: { action: 'tenant.create', entityId: res.body.id } })).toBe(1);
    });

    it('refuses a taken or reserved address, a duplicate email and a bad slug, and creates nothing', async () => {
      const before = await t.db.tenant.count();
      expect((await t.call('POST', '/tenants', { token: superAdmin.token, body })).status).toBe(409);
      expect((await t.call('POST', '/tenants', { token: superAdmin.token, body: { ...body, slug: 'api' } })).status).toBe(409);
      expect((await t.call('POST', '/tenants', { token: superAdmin.token, body: { ...body, slug: 'other-isp' } })).status).toBe(409); // same email
      expect((await t.call('POST', '/tenants', { token: superAdmin.token, body: { ...body, slug: 'Bad Slug!' } })).status).toBe(400);
      expect(await t.db.tenant.count()).toBe(before);
    });

    it('is for platform operators only', async () => {
      expect((await t.call('POST', '/tenants', { token: adminA.token, body: { ...body, slug: 'sneaky' } })).status).toBe(403);
      expect((await t.call('GET', '/tenants', { token: adminA.token })).status).toBe(403);
    });

    it('lists, reads, and suspends', async () => {
      const list = await t.call('GET', '/tenants', { token: superAdmin.token });
      expect(list.body.map((x: any) => x.slug)).toEqual(expect.arrayContaining(['alpha', 'beta', 'new-isp']));
      const id = list.body.find((x: any) => x.slug === 'new-isp').id;
      expect((await t.call('PATCH', `/tenants/${id}`, { token: superAdmin.token, body: { status: 'SUSPENDED', name: 'Renamed' } })).body).toMatchObject({ status: 'SUSPENDED', name: 'Renamed' });
      expect((await t.call('GET', `/tenants/${id}`, { token: superAdmin.token })).body.status).toBe('SUSPENDED');
      expect((await t.call('GET', '/tenants/00000000-0000-4000-8000-000000000000', { token: superAdmin.token })).status).toBe(404);
    });

    it('a suspended provider’s portal stops accepting new purchases', async () => {
      await t.call('PUT', '/payments/settings', { token: superAdmin.token, body: { tenantId: tenantA.id, toAccount: '1000200030004000' } });
      const plan = await t.plan(adminA.token, { code: 'SUSP' });
      const open = await t.call('POST', '/portal/alpha/purchases', { body: { planId: plan.id } });
      expect(open.status).toBe(201);
      await t.call('PATCH', `/tenants/${tenantA.id}`, { token: superAdmin.token, body: { status: 'SUSPENDED' } });
      expect((await t.call('POST', '/portal/alpha/purchases', { body: { planId: plan.id } })).status).toBe(404);
      await t.call('PATCH', `/tenants/${tenantA.id}`, { token: superAdmin.token, body: { status: 'ACTIVE' } });
    });
  });

  describe('users', () => {
    it('the platform owner adds staff to a provider; a provider\'s own admin may not', async () => {
      const res = await t.call('POST', '/users', { token: superAdmin.token, body: { tenantId: tenantA.id, email: 'Staff@Alpha.test', password: 'a-long-enough-password' } });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ email: 'staff@alpha.test', role: 'TENANT_ADMIN', tenantId: tenantA.id });
      expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|scrypt/i);
      expect((await t.call('POST', '/auth/login', { body: { email: 'staff@alpha.test', password: 'a-long-enough-password' } })).status).toBe(200);
      expect((await t.call('POST', '/users', { token: superAdmin.token, body: { tenantId: tenantA.id, email: 'staff@alpha.test', password: 'a-long-enough-password' } })).status).toBe(409);
      expect((await t.call('POST', '/users', { token: adminA.token, body: { email: 'x@alpha.test', password: 'a-long-enough-password' } })).status).toBe(403);
      const list = await t.call('GET', '/users', { token: adminA.token });
      expect(list.body.every((u: any) => u.tenantId === tenantA.id)).toBe(true);
    });

    it('the platform owner deactivating an account stops it at once; a provider admin cannot', async () => {
      const staff = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantA.id });
      expect((await t.call('GET', '/auth/me', { token: staff.token })).status).toBe(200);
      expect((await t.call('PATCH', `/users/${staff.id}`, { token: superAdmin.token, body: { isActive: false } })).body.isActive).toBe(false);
      expect((await t.call('GET', '/auth/me', { token: staff.token })).status).toBe(401);
      expect((await t.call('PATCH', `/users/${adminA.id}`, { token: adminA.token, body: { isActive: false } })).status).toBe(403);
    });

    it('a provider admin cannot change any user, whoever it belongs to', async () => {
      const other = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantB.id });
      expect((await t.call('PATCH', `/users/${other.id}`, { token: adminA.token, body: { isActive: false } })).status).toBe(403);
      expect((await t.call('POST', `/users/${other.id}/password`, { token: adminA.token, body: { password: 'a-long-enough-password' } })).status).toBe(403);
      const platform = await t.user({ role: 'SUPER_ADMIN' });
      expect((await t.call('PATCH', `/users/${platform.id}`, { token: adminA.token, body: { isActive: false } })).status).toBe(403);
    });

    it('the platform owner can reset a reseller’s forgotten password', async () => {
      const r = await t.reseller({ tenantId: tenantA.id });
      expect((await t.call('POST', `/users/${r.userId}/password`, { token: superAdmin.token, body: { password: 'brand-new-password-1' } })).status).toBe(204);
      const email = (await t.db.user.findUniqueOrThrow({ where: { id: r.userId } })).email;
      expect((await t.call('POST', '/auth/login', { body: { email, password: 'brand-new-password-1' } })).status).toBe(200);
      expect((await t.call('POST', '/auth/login', { body: { email, password: TEST_PASSWORD } })).status).toBe(401);
      expect((await t.call('POST', `/users/${r.userId}/password`, { token: superAdmin.token, body: { password: 'short' } })).status).toBe(400);
      expect((await t.call('POST', `/users/${r.userId}/password`, { token: r.token, body: { password: 'brand-new-password-2' } })).status).toBe(403);
    });

    it('anyone changes their own password by proving the current one', async () => {
      const u = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantA.id });
      const change = (current: string, next: string) => t.call('POST', '/auth/change-password', { token: u.token, body: { currentPassword: current, newPassword: next } });
      expect((await change('wrong-current-password', 'another-long-password')).status).toBe(401);
      expect((await change(TEST_PASSWORD, 'short')).status).toBe(400);
      expect((await change(TEST_PASSWORD, 'another-long-password')).status).toBe(204);
      expect((await t.call('POST', '/auth/login', { body: { email: u.email, password: 'another-long-password' } })).status).toBe(200);
      expect((await t.call('POST', '/auth/login', { body: { email: u.email, password: TEST_PASSWORD } })).status).toBe(401);
    });
  });

  describe('network devices', () => {
    it('registers a device, shows the RADIUS secret once, and stores the router password encrypted', async () => {
      const res = await t.call('POST', '/nas', { token: adminA.token, body: nasBody({ apiUser: 'billing', apiPassword: 'router-secret-pass' }) });
      expect(res.status).toBe(201);
      expect(res.body.radiusSecret).toMatch(/^[A-Za-z0-9_-]{24}$/);
      expect(res.body).toMatchObject({ tenantId: tenantA.id, hasApiPassword: true, apiUser: 'billing', apiPort: 8729, isActive: true });
      const row = await t.db.nasDevice.findUniqueOrThrow({ where: { id: res.body.id } });
      expect(row.nasname).toBe(row.tunnelIp);
      expect(row.secret).toBe(res.body.radiusSecret);
      expect(row.apiPassEnc).toMatch(/^v1:/);
      expect(row.apiPassEnc).not.toContain('router-secret-pass');
      expect(await t.db.auditLog.count({ where: { action: 'nas.create', entityId: String(res.body.id) } })).toBe(1);
    });

    it('never returns a secret or a password afterwards', async () => {
      const created = (await t.call('POST', '/nas', { token: adminA.token, body: nasBody({ apiUser: 'billing', apiPassword: 'router-secret-pass' }) })).body;
      const list = await t.call('GET', '/nas', { token: adminA.token });
      const got = await t.call('GET', `/nas/${created.id}`, { token: adminA.token });
      for (const body of [list.body, got.body]) {
        const text = JSON.stringify(body);
        expect(text).not.toContain(created.radiusSecret);
        expect(text).not.toContain('router-secret-pass');
        expect(text).not.toMatch(/apiPassEnc|"secret"/);
      }
      expect(got.body.hasApiPassword).toBe(true);
    });

    it('refuses a duplicate address or key, a bad key, and a password without a user', async () => {
      const first = nasBody();
      expect((await t.call('POST', '/nas', { token: adminA.token, body: first })).status).toBe(201);
      expect((await t.call('POST', '/nas', { token: adminB.token, body: { ...nasBody(), tunnelIp: first.tunnelIp } })).status).toBe(409);
      expect((await t.call('POST', '/nas', { token: adminB.token, body: { ...nasBody(), wgPublicKey: first.wgPublicKey } })).status).toBe(409);
      expect((await t.call('POST', '/nas', { token: adminA.token, body: nasBody({ wgPublicKey: 'not-a-key' }) })).status).toBe(400);
      expect((await t.call('POST', '/nas', { token: adminA.token, body: nasBody({ tunnelIp: '999.1.1.1' }) })).status).toBe(400);
      expect((await t.call('POST', '/nas', { token: adminA.token, body: nasBody({ apiPassword: 'pw' }) })).status).toBe(400);
    });

    it('rotates the secret, and keeps tenants apart', async () => {
      const d = (await t.call('POST', '/nas', { token: adminA.token, body: nasBody() })).body;
      const rotated = await t.call('POST', `/nas/${d.id}/rotate-secret`, { token: adminA.token });
      expect(rotated.body.radiusSecret).not.toBe(d.radiusSecret);
      expect((await t.db.nasDevice.findUniqueOrThrow({ where: { id: d.id } })).secret).toBe(rotated.body.radiusSecret);
      expect((await t.call('GET', `/nas/${d.id}`, { token: adminB.token })).status).toBe(404);
      expect((await t.call('POST', `/nas/${d.id}/rotate-secret`, { token: adminB.token })).status).toBe(404);
      expect((await t.call('PATCH', `/nas/${d.id}`, { token: adminB.token, body: { isActive: false } })).status).toBe(404);
      expect((await t.call('GET', '/nas', { token: adminB.token })).body.some((x: any) => x.id === d.id)).toBe(false);
    });

    it('updates, replaces and removes the router password, and deactivates a device', async () => {
      const d = (await t.call('POST', '/nas', { token: adminA.token, body: nasBody({ apiUser: 'u', apiPassword: 'first-pass' }) })).body;
      const before = (await t.db.nasDevice.findUniqueOrThrow({ where: { id: d.id } })).apiPassEnc;
      await t.call('PATCH', `/nas/${d.id}`, { token: adminA.token, body: { apiPassword: 'second-pass', shortname: 'Renamed' } });
      const after = await t.db.nasDevice.findUniqueOrThrow({ where: { id: d.id } });
      expect(after.apiPassEnc).not.toBe(before);
      expect(after.shortname).toBe('Renamed');
      expect((await t.call('PATCH', `/nas/${d.id}`, { token: adminA.token, body: { apiPassword: null } })).body.hasApiPassword).toBe(false);
      expect((await t.call('PATCH', `/nas/${d.id}`, { token: adminA.token, body: { isActive: false } })).body.isActive).toBe(false);
      expect((await t.call('PATCH', `/nas/${d.id}`, { token: adminA.token, body: {} })).status).toBe(400);
    });

    it('is for administrators only', async () => {
      const r = await t.reseller({ tenantId: tenantA.id });
      expect((await t.call('GET', '/nas', { token: r.token })).status).toBe(403);
      expect((await t.call('POST', '/nas', { token: r.token, body: nasBody() })).status).toBe(403);
    });
  });

  describe('sessions', () => {
    let deviceA: string;
    let deviceB: string;
    let reseller: { id: string; token: string };

    const open = (user: string, nas: string, extra = '') =>
      t.db.$executeRawUnsafe(
        `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime, acctsessiontime, acctinputoctets, acctoutputoctets, callingstationid, framedipaddress ${extra ? ', acctstoptime' : ''})
         VALUES ($1, $1, $2, $3::inet, now() - interval '10 minutes', now(), 600, 1000, 2000, 'AA:BB:CC:00:00:09', '10.5.0.9' ${extra ? ', now()' : ''})`,
        `s-${Math.random()}`, user, nas,
      );

    beforeAll(async () => {
      deviceA = (await t.call('POST', '/nas', { token: adminA.token, body: nasBody({ tunnelIp: '10.200.77.1', wgPublicKey: WG(901) }) })).body.tunnelIp;
      deviceB = (await t.call('POST', '/nas', { token: adminB.token, body: nasBody({ tunnelIp: '10.200.77.2', wgPublicKey: WG(902) }) })).body.tunnelIp;
      const planA = await t.plan(adminA.token, { code: 'SESS' });
      reseller = await t.reseller({ tenantId: tenantA.id });
      const other = await t.reseller({ tenantId: tenantA.id });
      const mine = (await t.call('POST', '/voucher-batches', { token: adminA.token, body: { planId: planA.id, quantity: 1, resellerId: reseller.id, prefix: 'RS' } })).body.codes[0];
      const theirs = (await t.call('POST', '/voucher-batches', { token: adminA.token, body: { planId: planA.id, quantity: 1, resellerId: other.id, prefix: 'OT' } })).body.codes[0];
      await open(mine, deviceA);
      await open(theirs, deviceA);
      await open(theirs, deviceA, 'closed');
      await open('SOMEONEELSE', deviceB);
    });

    it('shows a tenant its own online sessions, found through its devices', async () => {
      const res = await t.call('GET', '/sessions', { token: adminA.token });
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(2);
      expect(res.body.items[0]).toMatchObject({ device: { address: deviceA }, mac: 'AA:BB:CC:00:00:09', ip: '10.5.0.9', inputOctets: 1000, outputOctets: 2000, seconds: 600, stoppedAt: null, planCode: 'SESS' });
      expect(res.body.items.some((s: any) => s.voucher === 'SOMEONEELSE')).toBe(false);
      expect((await t.call('GET', '/sessions', { token: adminB.token })).body.items.map((s: any) => s.voucher)).toEqual(['SOMEONEELSE']);
    });

    it('shows finished sessions on request, and filters by voucher', async () => {
      const closed = await t.call('GET', '/sessions?state=closed', { token: adminA.token });
      expect(closed.body.items).toHaveLength(1);
      expect(closed.body.items[0].stoppedAt).not.toBeNull();
      const one = await t.call('GET', `/sessions?username=${closed.body.items[0].voucher.toLowerCase()}`, { token: adminA.token });
      expect(one.body.items.every((s: any) => s.voucher === closed.body.items[0].voucher)).toBe(true);
    });

    it('a reseller sees only sessions of their own vouchers', async () => {
      const res = await t.call('GET', '/sessions', { token: reseller.token });
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].voucher.startsWith('RS')).toBe(true);
    });

    it('pages with a cursor', async () => {
      const p1 = await t.call('GET', '/sessions?limit=1', { token: adminA.token });
      expect(p1.body.items).toHaveLength(1);
      expect(p1.body.nextCursor).toBeTruthy();
      const p2 = await t.call('GET', `/sessions?limit=1&cursor=${p1.body.nextCursor}`, { token: adminA.token });
      expect(p2.body.items).toHaveLength(1);
      expect(p2.body.items[0].id).not.toBe(p1.body.items[0].id);
      expect(p2.body.nextCursor).toBeNull();
      expect((await t.call('GET', '/sessions?cursor=abc', { token: adminA.token })).status).toBe(400);
    });
  });

  describe('reports', () => {
    let reseller: { id: string; token: string };
    let plan: any;

    beforeAll(async () => {
      plan = await t.plan(adminA.token, { code: 'REPORT', price: '1000' });
      reseller = await t.reseller({ tenantId: tenantA.id, balance: '100000' });
      const sale = (q: number) =>
        t.call('POST', '/pos/sales', { token: reseller.token, headers: { 'idempotency-key': `report-${q}-${Date.now()}-${Math.random()}` }, body: { planId: plan.id, quantity: q } });
      await sale(3);
      const second = await sale(2);
      await t.call('POST', `/sales/${second.body.transactionId}/refund`, { token: adminA.token });
      // An online sale, settled by hand.
      await t.db.transaction.create({ data: { tenantId: tenantA.id, type: 'ONLINE_SALE', status: 'SUCCEEDED', amount: '1500', idempotencyKey: `online-${Math.random()}` } });
    });

    it('totals a day’s takings: sales and online sales, less refunds', async () => {
      const res = await t.call('GET', '/reports/sales', { token: adminA.token });
      expect(res.status).toBe(200);
      expect(res.body.days).toHaveLength(1);
      // 3000 sold + 2000 sold - 2000 refunded + 1500 online
      expect(res.body.days[0]).toMatchObject({ revenue: '4500.00', count: 3 });
      expect(res.body).toMatchObject({ total: '4500.00', count: 3 });
    });

    it('a reseller sees what they spent, not the tenant’s takings', async () => {
      const res = await t.call('GET', '/reports/sales', { token: reseller.token });
      expect(res.body.total).toBe('3000.00');
    });

    it('puts a sale on the Khartoum day it happened, either side of Khartoum midnight (22:00 UTC)', async () => {
      const shop = await t.tenant('midnight');
      const owner = await t.user({ role: 'TENANT_ADMIN', tenantId: shop.id });
      const sale = (at: string, amount: string) =>
        t.db.transaction.create({ data: { tenantId: shop.id, type: 'ONLINE_SALE', status: 'SUCCEEDED', amount, createdAt: new Date(at), idempotencyKey: `mid-${at}` } });
      await sale('2026-03-10T21:30:00Z', '100'); // 23:30 on the 10th in Khartoum
      await sale('2026-03-10T22:30:00Z', '200'); // 00:30 on the 11th in Khartoum
      await sale('2026-03-11T10:00:00Z', '400');
      const res = await t.call('GET', '/reports/sales?from=2026-03-10&to=2026-03-11', { token: owner.token });
      expect(res.body.days).toEqual([
        { day: '2026-03-10', count: 1, revenue: '100.00' },
        { day: '2026-03-11', count: 2, revenue: '600.00' },
      ]);
    });

    it('does not mix tenants, and honours the date range', async () => {
      expect((await t.call('GET', '/reports/sales', { token: adminB.token })).body.days).toEqual([]);
      const old = await t.call('GET', '/reports/sales?from=2020-01-01&to=2020-01-31', { token: adminA.token });
      expect(old.body).toMatchObject({ days: [], total: '0.00' });
      expect((await t.call('GET', '/reports/sales?from=2026-12-01&to=2026-01-01', { token: adminA.token })).status).toBe(400);
      expect((await t.call('GET', '/reports/sales?from=bad', { token: adminA.token })).status).toBe(400);
    });

    it('summarises vouchers, sessions, review queue and today for the dashboard', async () => {
      const res = await t.call('GET', '/reports/summary', { token: adminA.token });
      expect(res.status).toBe(200);
      expect(res.body.vouchersByStatus.UNUSED).toBeGreaterThan(0);
      expect(res.body.vouchersByStatus.REFUNDED).toBe(2);
      expect(res.body.sessionsOnline).toBe(2);
      expect(res.body.receiptsAwaitingReview).toBe(0);
      expect(res.body.today).toMatchObject({ revenue: '4500.00', count: 3 });
      expect((await t.call('GET', '/reports/summary', { token: reseller.token })).status).toBe(403);
    });

    it('reports usage from the daily rollup, scoped to the tenant', async () => {
      const code = (await t.db.voucher.findFirstOrThrow({ where: { tenantId: tenantA.id, planId: plan.id } })).username;
      const day = new Date().toISOString().slice(0, 10);
      await t.db.$executeRawUnsafe(
        `INSERT INTO usage_daily (day, username, nasipaddress, sessions, session_seconds, input_octets, output_octets) VALUES ($1::date, $2, '10.200.77.1', 2, 900, 5000, 7000), ($1::date, 'NOTOURS', '10.200.77.1', 9, 9, 9, 9)`,
        day, code,
      );
      const res = await t.call('GET', '/reports/usage', { token: adminA.token });
      expect(res.body.days).toEqual([{ day, sessions: 2, seconds: 900, inputOctets: 5000, outputOctets: 7000 }]);
    });
  });
});
