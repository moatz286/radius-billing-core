import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('plans and vouchers', () => {
  let t: TestApp;
  let tenantA: { id: string };
  let tenantB: { id: string };
  let adminA: { token: string };
  let adminB: { token: string };
  let superAdmin: { token: string };

  beforeAll(async () => {
    t = await startTestApp('radius_api_catalog_test');
    tenantA = await t.tenant('alpha');
    tenantB = await t.tenant('beta');
    adminA = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantA.id });
    adminB = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantB.id });
    superAdmin = await t.user({ role: 'SUPER_ADMIN' });
  }, 180_000);
  afterAll(() => t?.close());

  describe('plans', () => {
    const body = { code: 'DAY1', name: 'One day', price: '1500.50', validitySeconds: 86_400, downKbps: 4096, upKbps: 1024 };

    it('creates a plan, writes its FreeRADIUS group, and audits it', async () => {
      const res = await t.call('POST', '/plans', { token: adminA.token, body: { ...body, uptimeSeconds: 7200, dataMiB: 1024 } });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ code: 'DAY1', price: '1500.50', dataMiB: 1024, simultaneousUse: 1, interimInterval: 300, isActive: true, tenantId: tenantA.id });
      expect(res.body.radiusGroup).toBeUndefined();
      const plan = await t.db.plan.findUniqueOrThrow({ where: { id: res.body.id } });
      const check = await t.db.radgroupcheck.findMany({ where: { groupname: plan.radiusGroup }, orderBy: { attribute: 'asc' } });
      expect(check.map((r) => `${r.attribute}${r.op}${r.value}`)).toEqual(['Max-All-Session:=7200', 'Max-Total-Octets:=1073741824', 'Simultaneous-Use:=1']);
      const reply = await t.db.radgroupreply.findMany({ where: { groupname: plan.radiusGroup } });
      expect(reply.find((r) => r.attribute === 'Mikrotik-Rate-Limit')?.value).toBe('1024k/4096k');
      expect(await t.db.auditLog.count({ where: { action: 'plan.create', entityId: res.body.id } })).toBe(1);
    });

    it('refuses a duplicate code within a tenant but allows it in another', async () => {
      expect((await t.call('POST', '/plans', { token: adminA.token, body })).status).toBe(409);
      expect((await t.call('POST', '/plans', { token: adminB.token, body })).status).toBe(201);
    });

    it('validates the input', async () => {
      const bad = await t.call('POST', '/plans', { token: adminA.token, body: { ...body, code: 'X', price: '12.345', downKbps: 1 } });
      expect(bad.status).toBe(400);
      const msg = JSON.stringify(bad.body);
      expect(msg).toContain('code');
      expect(msg).toContain('price');
      expect(msg).toContain('downKbps');
    });

    it('keeps tenants apart', async () => {
      const mine = (await t.call('GET', '/plans', { token: adminA.token })).body;
      const theirs = (await t.call('GET', '/plans', { token: adminB.token })).body;
      expect(mine.every((p: any) => p.tenantId === tenantA.id)).toBe(true);
      expect(theirs.every((p: any) => p.tenantId === tenantB.id)).toBe(true);
      expect((await t.call('GET', `/plans/${mine[0].id}`, { token: adminB.token })).status).toBe(404);
      expect((await t.call('PATCH', `/plans/${mine[0].id}`, { token: adminB.token, body: { name: 'x' } })).status).toBe(404);
    });

    it('rejects a tenant that is not the caller’s, and asks a super admin to name one', async () => {
      expect((await t.call('POST', '/plans', { token: adminA.token, body: { ...body, code: 'OTHER', tenantId: tenantB.id } })).status).toBe(403);
      expect((await t.call('POST', '/plans', { token: superAdmin.token, body: { ...body, code: 'SA1' } })).status).toBe(400);
      expect((await t.call('POST', '/plans', { token: superAdmin.token, body: { ...body, code: 'SA1', tenantId: tenantA.id } })).status).toBe(201);
    });

    it('updates a plan and re-syncs the shared group', async () => {
      const created = (await t.call('POST', '/plans', { token: adminA.token, body: { ...body, code: 'UPD', uptimeSeconds: 3600 } })).body;
      const res = await t.call('PATCH', `/plans/${created.id}`, { token: adminA.token, body: { uptimeSeconds: null, upKbps: 2048, price: 2000 } });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ uptimeSeconds: null, upKbps: 2048, price: '2000.00' });
      const group = (await t.db.plan.findUniqueOrThrow({ where: { id: created.id } })).radiusGroup;
      expect((await t.db.radgroupcheck.findMany({ where: { groupname: group } })).map((r) => r.attribute)).toEqual(['Simultaneous-Use']);
      expect((await t.db.radgroupreply.findFirstOrThrow({ where: { groupname: group, attribute: 'Mikrotik-Rate-Limit' } })).value).toBe('2048k/4096k');
    });

    it('refuses an empty update and a changed code', async () => {
      const p = (await t.call('GET', '/plans', { token: adminA.token })).body[0];
      expect((await t.call('PATCH', `/plans/${p.id}`, { token: adminA.token, body: {} })).status).toBe(400);
      expect((await t.call('PATCH', `/plans/${p.id}`, { token: adminA.token, body: { code: 'NEW' } })).status).toBe(400);
    });

    it('shows a reseller only plans that can be sold, and does not let them change any', async () => {
      const inactive = await t.plan(adminA.token, { code: 'OLD' });
      await t.call('PATCH', `/plans/${inactive.id}`, { token: adminA.token, body: { isActive: false } });
      const r = await t.reseller({ tenantId: tenantA.id });
      const list = (await t.call('GET', '/plans', { token: r.token })).body;
      expect(list.some((p: any) => p.code === 'OLD')).toBe(false);
      expect(list.length).toBeGreaterThan(0);
      expect((await t.call('GET', `/plans/${inactive.id}`, { token: r.token })).status).toBe(404);
      expect((await t.call('POST', '/plans', { token: r.token, body })).status).toBe(403);
      expect((await t.call('PATCH', `/plans/${list[0].id}`, { token: r.token, body: { name: 'x' } })).status).toBe(403);
    });

    it('needs a sign-in', async () => {
      expect((await t.call('GET', '/plans')).status).toBe(401);
    });
  });

  describe('voucher batches', () => {
    let plan: any;
    beforeAll(async () => {
      plan = await t.plan(adminA.token, { code: 'BATCHPLAN', uptimeSeconds: 3600 });
    });

    it('generates loginable vouchers and returns the codes to print', async () => {
      const res = await t.call('POST', '/voucher-batches', { token: adminA.token, body: { planId: plan.id, quantity: 25, prefix: '770077', layout: 'T80' } });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ quantity: 25, layout: 'T80', status: 'READY', planId: plan.id });
      expect(res.body.codes).toHaveLength(25);
      expect(new Set(res.body.codes).size).toBe(25);
      expect(res.body.codes.every((c: string) => c.startsWith('770077') && c.length === 16 && /^\d+$/.test(c.slice(6)))).toBe(true);

      const group = (await t.db.plan.findUniqueOrThrow({ where: { id: plan.id } })).radiusGroup;
      const code = res.body.codes[0];
      expect(await t.db.radcheck.findFirstOrThrow({ where: { username: code } })).toMatchObject({ attribute: 'Cleartext-Password', value: code });
      expect((await t.db.radusergroup.findFirstOrThrow({ where: { username: code } })).groupname).toBe(group);
      expect(await t.db.voucherUsage.findUniqueOrThrow({ where: { username: code } })).toMatchObject({ closedOctets: 0n });
      expect(await t.db.voucher.count({ where: { batchId: res.body.id, status: 'UNUSED' } })).toBe(25);
    });

    it('creates nothing when the batch fails', async () => {
      const before = await t.db.voucher.count();
      const res = await t.call('POST', '/voucher-batches', { token: adminA.token, body: { planId: '00000000-0000-4000-8000-000000000000', quantity: 5 } });
      expect(res.status).toBe(404);
      expect(await t.db.voucher.count()).toBe(before);
      expect(await t.db.voucherBatch.count({ where: { status: 'GENERATING' } })).toBe(0);
    });

    it('refuses another tenant’s plan (404), an inactive plan (400), and a reseller outside the tenant (404)', async () => {
      expect((await t.call('POST', '/voucher-batches', { token: adminB.token, body: { planId: plan.id, quantity: 1 } })).status).toBe(404);
      const off = await t.plan(adminA.token, { code: 'OFFPLAN' });
      await t.call('PATCH', `/plans/${off.id}`, { token: adminA.token, body: { isActive: false } });
      expect((await t.call('POST', '/voucher-batches', { token: adminA.token, body: { planId: off.id, quantity: 1 } })).status).toBe(400); // exists, but cannot be sold
      const foreign = await t.reseller({ tenantId: tenantB.id });
      expect((await t.call('POST', '/voucher-batches', { token: adminA.token, body: { planId: plan.id, quantity: 1, resellerId: foreign.id } })).status).toBe(404);
    });

    it('limits the batch size and hides the route from resellers', async () => {
      expect((await t.call('POST', '/voucher-batches', { token: adminA.token, body: { planId: plan.id, quantity: 2001 } })).status).toBe(400);
      expect((await t.call('POST', '/voucher-batches', { token: adminA.token, body: { planId: plan.id, quantity: 0 } })).status).toBe(400);
      const r = await t.reseller({ tenantId: tenantA.id });
      expect((await t.call('POST', '/voucher-batches', { token: r.token, body: { planId: plan.id, quantity: 1 } })).status).toBe(403);
    });

    it('generates a large batch in one go', async () => {
      const res = await t.call('POST', '/voucher-batches', { token: adminA.token, body: { planId: plan.id, quantity: 2000 } });
      expect(res.status).toBe(201);
      expect(res.body.codes).toHaveLength(2000);
      expect(await t.db.radcheck.count({ where: { username: { in: res.body.codes } } })).toBe(2000);
    }, 60_000);
  });

  describe('listing and visibility', () => {
    let plan: any;
    let reseller: { id: string; token: string };
    let otherReseller: { id: string; token: string };
    let mine: string[];
    let theirs: string[];

    beforeAll(async () => {
      plan = await t.plan(adminA.token, { code: 'LISTPLAN' });
      reseller = await t.reseller({ tenantId: tenantA.id });
      otherReseller = await t.reseller({ tenantId: tenantA.id });
      mine = (await t.call('POST', '/voucher-batches', { token: adminA.token, body: { planId: plan.id, quantity: 4, resellerId: reseller.id, prefix: '110033' } })).body.codes;
      theirs = (await t.call('POST', '/voucher-batches', { token: adminA.token, body: { planId: plan.id, quantity: 3, resellerId: otherReseller.id, prefix: '220044' } })).body.codes;
    });

    it('a reseller sees only their own vouchers', async () => {
      const res = await t.call('GET', '/vouchers?limit=200', { token: reseller.token });
      expect(res.body.items.map((v: any) => v.code).sort()).toEqual([...mine].sort());
      expect((await t.call('GET', `/vouchers/${theirs[0]}`, { token: reseller.token })).status).toBe(404);
      expect((await t.call('GET', `/vouchers/${mine[0]}`, { token: reseller.token })).status).toBe(200);
    });

    it('an admin sees the whole tenant but never another tenant’s', async () => {
      expect((await t.call('GET', `/vouchers/${theirs[0]}`, { token: adminA.token })).status).toBe(200);
      expect((await t.call('GET', `/vouchers/${theirs[0]}`, { token: adminB.token })).status).toBe(404);
      const listB = await t.call('GET', '/vouchers?limit=200', { token: adminB.token });
      expect(listB.body.items).toHaveLength(0);
    });

    it('filters by status, batch and code prefix, and pages with a cursor', async () => {
      const byPrefix = await t.call('GET', '/vouchers?q=220044', { token: adminA.token });
      expect(byPrefix.body.items).toHaveLength(3);
      const p1 = await t.call('GET', '/vouchers?q=110033&limit=3', { token: adminA.token });
      expect(p1.body.items).toHaveLength(3);
      expect(p1.body.nextCursor).toBeTruthy();
      const p2 = await t.call('GET', `/vouchers?q=110033&limit=3&cursor=${p1.body.nextCursor}`, { token: adminA.token });
      expect(p2.body.items).toHaveLength(1);
      expect(p2.body.nextCursor).toBeNull();
      const all = [...p1.body.items, ...p2.body.items].map((v: any) => v.code);
      expect(new Set(all).size).toBe(4);
      expect((await t.call('GET', '/vouchers?status=ACTIVE&q=110033', { token: adminA.token })).body.items).toHaveLength(0);
    });

    it('shows a voucher’s usage', async () => {
      await t.db.voucherUsage.update({ where: { username: mine[0] }, data: { closedOctets: 123456n, closedSeconds: 99 } });
      const v = await t.call('GET', `/vouchers/${mine[0].toLowerCase()}`, { token: adminA.token });
      expect(v.body).toMatchObject({ code: mine[0], status: 'UNUSED', usage: { octets: 123456, seconds: 99 } });
    });
  });

  describe('disable and enable', () => {
    let code: string;
    beforeAll(async () => {
      const plan = await t.plan(adminA.token, { code: 'DISPLAN' });
      code = (await t.call('POST', '/voucher-batches', { token: adminA.token, body: { planId: plan.id, quantity: 1 } })).body.codes[0];
    });

    it('blocks the login in FreeRADIUS and restores it', async () => {
      const off = await t.call('POST', `/vouchers/${code}/disable`, { token: adminA.token });
      expect(off.body.status).toBe('DISABLED');
      expect(await t.db.radcheck.findFirstOrThrow({ where: { username: code, attribute: 'Auth-Type' } })).toMatchObject({ value: 'Reject' });
      expect((await t.call('POST', `/vouchers/${code}/disable`, { token: adminA.token })).status).toBe(409); // already off
      const on = await t.call('POST', `/vouchers/${code}/enable`, { token: adminA.token });
      expect(on.body.status).toBe('UNUSED');
      expect(await t.db.radcheck.count({ where: { username: code, attribute: 'Auth-Type' } })).toBe(0);
      expect((await t.call('POST', `/vouchers/${code}/enable`, { token: adminA.token })).status).toBe(409); // already on
      expect(await t.db.auditLog.count({ where: { entityId: (await t.db.voucher.findFirstOrThrow({ where: { username: code } })).id, action: { startsWith: 'voucher.' } } })).toBe(2);
    });

    it('restores an already-activated voucher as ACTIVE', async () => {
      await t.db.voucher.update({ where: { username: code }, data: { activatedAt: new Date() } });
      await t.call('POST', `/vouchers/${code}/disable`, { token: adminA.token });
      expect((await t.call('POST', `/vouchers/${code}/enable`, { token: adminA.token })).body.status).toBe('ACTIVE');
    });

    it('is limited to admins of the voucher’s own tenant', async () => {
      expect((await t.call('POST', `/vouchers/${code}/disable`, { token: adminB.token })).status).toBe(404);
      const r = await t.reseller({ tenantId: tenantA.id });
      expect((await t.call('POST', `/vouchers/${code}/disable`, { token: r.token })).status).toBe(403);
    });

    it('will not disable a voucher that is already finished', async () => {
      await t.db.voucher.update({ where: { username: code }, data: { status: 'EXPIRED' } });
      expect((await t.call('POST', `/vouchers/${code}/disable`, { token: adminA.token })).status).toBe(409);
    });
  });
});
