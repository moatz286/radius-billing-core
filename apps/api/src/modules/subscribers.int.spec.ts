import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expireSubscribers } from '@app/radius';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('subscriber accounts', () => {
  let t: TestApp;
  let tenantA: { id: string };
  let tenantB: { id: string };
  let adminA: { id: string; token: string };
  let adminB: { token: string };
  let plan: any; // price 1000, valid 30 days
  let plan2: any;
  let n = 0;
  const key = () => `sub-key-${++n}-${Date.now()}`;
  const name = () => `cust${++n}${Date.now() % 100000}`;

  beforeAll(async () => {
    t = await startTestApp('radius_api_subscribers_test');
    tenantA = await t.tenant('subs-a');
    tenantB = await t.tenant('subs-b');
    adminA = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantA.id });
    adminB = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantB.id });
    plan = await t.plan(adminA.token, { code: 'HOME', price: '1000', validitySeconds: 30 * 86_400, dataMiB: 1000 });
    plan2 = await t.plan(adminA.token, { code: 'PRO', price: '2500', validitySeconds: 30 * 86_400 });
    // The API does not expose a plan's FreeRADIUS group; the tests compare against it.
    plan.radiusGroup = (await t.db.plan.findUniqueOrThrow({ where: { id: plan.id } })).radiusGroup;
    plan2.radiusGroup = (await t.db.plan.findUniqueOrThrow({ where: { id: plan2.id } })).radiusGroup;
  }, 180_000);
  afterAll(() => t?.close());

  const create = (token: string, body: Record<string, unknown> = {}, k: string | null = key()) =>
    t.call('POST', '/subscribers', { token, headers: k ? { 'idempotency-key': k } : {}, body: { username: name(), fullName: 'Ali Hassan', planId: plan.id, ...body } });
  const renew = (token: string, id: string, body: Record<string, unknown> = {}, k = key()) => t.call('POST', `/subscribers/${id}/renew`, { token, headers: { 'idempotency-key': k }, body });
  const login = async (username: string) => ({
    check: await t.db.radcheck.findMany({ where: { username } }),
    groups: await t.db.radusergroup.findMany({ where: { username } }),
    reply: await t.db.radreply.findMany({ where: { username } }),
  });
  const accounting = (username: string, ip: string, minutesAgo = 1, stopped = false) =>
    t.db.$executeRawUnsafe(
      `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime, acctstoptime) VALUES ($1, $1, $2, $3::inet, now() - interval '${minutesAgo} minutes', now() - interval '${minutesAgo} minutes', ${stopped ? 'now()' : 'NULL'})`,
      `s-${Math.random()}`, username, ip,
    );

  describe('creating', () => {
    it('adds, charges the first period, and makes the login work', async () => {
      const res = await create(adminA.token, { username: 'ali.home', password: 'secret1', phone: '0912345678', staticIp: '10.50.0.9', boundMac: 'aa-bb-cc-dd-ee-01' });
      expect(res.status).toBe(201);
      expect(res.body.password).toBe('secret1');
      expect(res.body.subscriber).toMatchObject({ username: 'ali.home', status: 'ACTIVE', planCode: 'HOME', service: 'PPPOE', staticIp: '10.50.0.9', boundMac: 'AA:BB:CC:DD:EE:01', online: false });
      expect(res.body.subscriber.daysLeft).toBe(30);
      expect(res.body.activation).toMatchObject({ total: '0.00', retailTotal: '1000.00', balance: null });
      const l = await login('ali.home');
      expect(l.check.find((r) => r.attribute === 'Cleartext-Password')?.value).toBe('secret1');
      expect(l.check.find((r) => r.attribute === 'Expiration')).toBeDefined();
      expect(l.check.find((r) => r.attribute === 'Auth-Type')).toBeUndefined();
      expect(l.check.find((r) => r.attribute === 'Calling-Station-Id')?.value).toBe('AA:BB:CC:DD:EE:01');
      expect(l.groups.map((g) => g.groupname)).toEqual([plan.radiusGroup]);
      expect(l.reply).toMatchObject([{ attribute: 'Framed-IP-Address', value: '10.50.0.9' }]);
      const tx = await t.db.transaction.findFirstOrThrow({ where: { subscriberId: res.body.subscriber.id } });
      expect(tx).toMatchObject({ type: 'SUBSCRIPTION', createdBy: adminA.id });
      expect(tx.amount.toFixed(2)).toBe('-1000.00');
    });
    it('generates a password when none is given', async () => {
      const res = await create(adminA.token);
      expect(res.body.password).toMatch(/^[a-z2-9]{8}$/);
    });
    it('without activation keeps the login closed and charges nothing', async () => {
      const res = await create(adminA.token, { activate: false }, null);
      expect(res.status).toBe(201);
      expect(res.body.subscriber).toMatchObject({ status: 'PENDING', expiresAt: null, daysLeft: null });
      expect(res.body.activation).toBeNull();
      expect((await login(res.body.subscriber.username)).check.find((r) => r.attribute === 'Auth-Type')?.value).toBe('Reject');
      expect(await t.db.transaction.count({ where: { subscriberId: res.body.subscriber.id } })).toBe(0);
    });
    it('needs an Idempotency-Key to charge, and replays a retry without charging twice', async () => {
      expect((await create(adminA.token, {}, null)).status).toBe(400);
      const k = key();
      const body = { username: name(), planId: plan.id };
      const first = await create(adminA.token, body, k);
      const again = await create(adminA.token, body, k);
      expect(again.status).toBe(201);
      expect(again.body).toMatchObject({ replayed: true, password: null });
      expect(again.body.subscriber.id).toBe(first.body.subscriber.id);
      expect(await t.db.transaction.count({ where: { subscriberId: first.body.subscriber.id } })).toBe(1);
      expect((await create(adminA.token, { ...body, planId: plan2.id }, k)).body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    });
    it('refuses a taken or malformed username, and another tenant\'s plan', async () => {
      await create(adminA.token, { username: 'taken.one' });
      const dup = await create(adminA.token, { username: 'taken.one' });
      expect(dup.status).toBe(409);
      expect(dup.body.code).toBe('SUBSCRIBER_USERNAME_TAKEN');
      expect((await create(adminA.token, { username: 'Upper' })).status).toBe(400);
      expect((await create(adminA.token, { username: 'a b' })).status).toBe(400);
      expect((await create(adminB.token)).status).toBe(404);
    });
  });

  describe('renewing', () => {
    it('extends from the current end, resets usage, and replays safely', async () => {
      const made = await create(adminA.token);
      const { id, username } = made.body.subscriber;
      await t.db.voucherUsage.update({ where: { username }, data: { closedSeconds: 500, closedOctets: 2048n } });
      const k = key();
      const res = await renew(adminA.token, id, { periods: 2 }, k);
      expect(res.status).toBe(201);
      expect(res.body.subscriber.daysLeft).toBe(90); // 30 left + 60 bought
      expect(new Date(res.body.previousExpiresAt).getTime()).toBe(new Date(made.body.subscriber.expiresAt).getTime());
      expect(res.body).toMatchObject({ total: '0.00', retailTotal: '2000.00' });
      expect(await t.db.voucherUsage.findUniqueOrThrow({ where: { username } })).toMatchObject({ closedSeconds: 0, closedOctets: 0n });
      const tx = await t.db.transaction.findFirstOrThrow({ where: { idempotencyKey: `subscription:renew:${id}:${k}` } });
      expect(tx.meta).toMatchObject({ usageBefore: { seconds: 500, bytes: 2048 }, periods: 2 });
      const again = await renew(adminA.token, id, { periods: 2 }, k);
      expect(again.body).toMatchObject({ replayed: true, transactionId: res.body.transactionId });
      expect(await t.db.transaction.count({ where: { subscriberId: id } })).toBe(2);
      expect((await renew(adminA.token, id, { periods: 3 }, k)).body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect((await t.call('POST', `/subscribers/${id}/renew`, { token: adminA.token, body: {} })).status).toBe(400); // no key
    });
    it('brings an expired subscriber back from now, and can move to another plan', async () => {
      const made = await create(adminA.token);
      const { id, username } = made.body.subscriber;
      await t.db.subscriber.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 3600_000) } });
      const report = await expireSubscribers(t.db, { now: new Date() });
      expect(report.expired).toBeGreaterThanOrEqual(1);
      expect((await t.db.subscriber.findUniqueOrThrow({ where: { id } })).status).toBe('EXPIRED');
      expect((await login(username)).check.find((r) => r.attribute === 'Auth-Type')?.value).toBe('Reject');
      const res = await renew(adminA.token, id, { planId: plan2.id });
      expect(res.body.subscriber).toMatchObject({ status: 'ACTIVE', planCode: 'PRO', daysLeft: 30 });
      expect(res.body.retailTotal).toBe('2500.00');
      const l = await login(username);
      expect(l.check.find((r) => r.attribute === 'Auth-Type')).toBeUndefined();
      expect(l.groups.map((g) => g.groupname)).toEqual([plan2.radiusGroup]);
    });
    it('takes cash and refuses too little', async () => {
      const { id } = (await create(adminA.token)).body.subscriber;
      expect((await renew(adminA.token, id, { tender: { method: 'CASH', received: '900' } })).body.code).toBe('TENDER_TOO_LOW');
      const ok = await renew(adminA.token, id, { tender: { method: 'CASH', received: '1500' } });
      expect(ok.body.tender).toEqual({ method: 'CASH', received: '1500.00', change: '500.00' });
    });
    it('a reseller pays from the wallet with their discount, and cannot overspend', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '1500', creditLimit: '0', discountPct: '10' });
      const res = await create(r.token, { password: 'pw1234' });
      expect(res.status).toBe(201);
      expect(res.body.activation).toMatchObject({ total: '900.00', retailTotal: '1000.00', balance: '600.00' });
      expect(res.body.subscriber.resellerId).toBe(r.id);
      const { id } = res.body.subscriber;
      const poor = await renew(r.token, id, { periods: 1 }); // 900 > 600
      expect(poor.status).toBe(402);
      expect(poor.body).toMatchObject({ code: 'WALLET_INSUFFICIENT', available: '600.00' });
      expect(await t.db.transaction.count({ where: { subscriberId: id } })).toBe(1);
    });
    it('is refused while disabled', async () => {
      const { id } = (await create(adminA.token)).body.subscriber;
      await t.call('POST', `/subscribers/${id}/disable`, { token: adminA.token });
      const res = await renew(adminA.token, id);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('SUBSCRIBER_DISABLED');
    });
  });

  describe('looking after an account', () => {
    it('disables, cuts the session off, and enables back to what it was', async () => {
      const dev = await t.call('POST', '/nas', { token: adminA.token, body: { shortname: 'R', tunnelIp: '10.200.9.2', wgPublicKey: `${'B'.repeat(43)}=` } });
      const made = await create(adminA.token);
      const { id, username } = made.body.subscriber;
      await accounting(username, dev.body.tunnelIp);
      const off = await t.call('POST', `/subscribers/${id}/disable`, { token: adminA.token });
      expect(off.body.status).toBe('DISABLED');
      expect((await login(username)).check.find((r) => r.attribute === 'Auth-Type')?.value).toBe('Reject');
      expect(await t.db.sessionCommand.count({ where: { username, kind: 'DISCONNECT', reason: 'subscriber-disabled' } })).toBe(1);
      const on = await t.call('POST', `/subscribers/${id}/enable`, { token: adminA.token });
      expect(on.body.status).toBe('ACTIVE');
      expect((await login(username)).check.find((r) => r.attribute === 'Auth-Type')).toBeUndefined();
      // a never-paid account stays closed after enabling
      const pending = (await create(adminA.token, { activate: false }, null)).body.subscriber;
      await t.call('POST', `/subscribers/${pending.id}/disable`, { token: adminA.token });
      expect((await t.call('POST', `/subscribers/${pending.id}/enable`, { token: adminA.token })).body.status).toBe('PENDING');
      expect((await login(pending.username)).check.find((r) => r.attribute === 'Auth-Type')?.value).toBe('Reject');
    });
    it('resets the password, edits details, and changes plan and address', async () => {
      const { id, username } = (await create(adminA.token)).body.subscriber;
      const reset = await t.call('POST', `/subscribers/${id}/password`, { token: adminA.token, body: { password: 'newpass9' } });
      expect(reset.body).toEqual({ id, username, password: 'newpass9' });
      expect((await login(username)).check.find((r) => r.attribute === 'Cleartext-Password')?.value).toBe('newpass9');
      expect((await t.call('POST', `/subscribers/${id}/password`, { token: adminA.token, body: {} })).body.password).toMatch(/^[a-z2-9]{8}$/);
      const patched = await t.call('PATCH', `/subscribers/${id}`, { token: adminA.token, body: { fullName: 'Renamed', phone: null, staticIp: '10.50.0.77', planId: plan2.id } });
      expect(patched.body).toMatchObject({ fullName: 'Renamed', phone: null, staticIp: '10.50.0.77', planCode: 'PRO' });
      const l = await login(username);
      expect(l.groups.map((g) => g.groupname)).toEqual([plan2.radiusGroup]);
      expect(l.reply).toMatchObject([{ attribute: 'Framed-IP-Address', value: '10.50.0.77' }]);
      expect((await t.call('PATCH', `/subscribers/${id}`, { token: adminA.token, body: { staticIp: null } })).body.staticIp).toBeNull();
      expect((await login(username)).reply).toEqual([]);
      expect((await t.call('PATCH', `/subscribers/${id}`, { token: adminA.token, body: {} })).status).toBe(400);
    });
    it('deletes only when offline, and removes the login', async () => {
      const dev = await t.call('POST', '/nas', { token: adminA.token, body: { shortname: 'R2', tunnelIp: '10.200.9.3', wgPublicKey: `${'C'.repeat(43)}=` } });
      const { id, username } = (await create(adminA.token)).body.subscriber;
      await accounting(username, dev.body.tunnelIp);
      const busy = await t.call('DELETE', `/subscribers/${id}`, { token: adminA.token });
      expect(busy.status).toBe(409);
      expect(busy.body.code).toBe('SUBSCRIBER_ONLINE');
      const q = await t.call('POST', `/subscribers/${id}/disconnect`, { token: adminA.token });
      expect(q.body.queued).toBe(1);
      await t.db.$executeRawUnsafe(`UPDATE radacct SET acctstoptime = now() WHERE username = $1`, username);
      expect((await t.call('DELETE', `/subscribers/${id}`, { token: adminA.token })).body).toEqual({ deleted: true });
      const l = await login(username);
      expect([l.check.length, l.groups.length]).toEqual([0, 0]);
      expect((await t.call('GET', `/subscribers/${id}`, { token: adminA.token })).status).toBe(404);
      expect(await t.db.transaction.count({ where: { subscriberId: id } })).toBe(1); // the ledger stays
    });
    it('lets a reseller see and renew only their own, and not lock or delete', async () => {
      const r1 = await t.reseller({ tenantId: tenantA.id, balance: '50000' });
      const r2 = await t.reseller({ tenantId: tenantA.id, balance: '50000' });
      const mine = (await create(r1.token)).body.subscriber;
      const theirs = (await create(r2.token)).body.subscriber;
      const list = (await t.call('GET', '/subscribers', { token: r1.token })).body.items.map((s: any) => s.id);
      expect(list).toContain(mine.id);
      expect(list).not.toContain(theirs.id);
      expect((await t.call('GET', `/subscribers/${theirs.id}`, { token: r1.token })).status).toBe(404);
      expect((await renew(r1.token, theirs.id)).status).toBe(404);
      expect((await t.call('POST', `/subscribers/${mine.id}/disable`, { token: r1.token })).status).toBe(403);
      expect((await t.call('DELETE', `/subscribers/${mine.id}`, { token: r1.token })).status).toBe(403);
      expect((await t.call('PATCH', `/subscribers/${mine.id}`, { token: r1.token, body: { planId: plan2.id } })).status).toBe(403);
      expect((await create(r1.token, { resellerId: r2.id })).status).toBe(403);
    });
    it("never shows another tenant's subscribers", async () => {
      const { id } = (await create(adminA.token)).body.subscriber;
      expect((await t.call('GET', `/subscribers/${id}`, { token: adminB.token })).status).toBe(404);
      expect((await t.call('GET', '/subscribers', { token: adminB.token })).body.items).toEqual([]);
      expect((await t.call('POST', `/subscribers/${id}/disable`, { token: adminB.token })).status).toBe(404);
    });
  });

  describe('reading', () => {
    it('lists with filters and a summary, and shows detail with sessions and renewals', async () => {
      const tag = `zz${Date.now() % 100000}`;
      const dev = await t.call('POST', '/nas', { token: adminA.token, body: { shortname: 'R3', tunnelIp: '10.200.9.4', wgPublicKey: `${'D'.repeat(43)}=` } });
      const on = (await create(adminA.token, { username: `${tag}-on`, fullName: 'Omar Online' })).body.subscriber;
      const off = (await create(adminA.token, { username: `${tag}-off`, fullName: 'Osman Offline', phone: '0999000111' })).body.subscriber;
      await accounting(on.username, dev.body.tunnelIp);
      await t.db.voucherUsage.update({ where: { username: on.username }, data: { closedSeconds: 60, closedOctets: 4096n } });
      await t.db.subscriber.update({ where: { id: off.id }, data: { expiresAt: new Date(Date.now() + 2 * 86_400_000) } });
      const get = async (qs: string) => (await t.call('GET', `/subscribers?${qs}`, { token: adminA.token })).body;
      expect((await get(`q=${tag}`)).items).toHaveLength(2);
      expect((await get(`q=OMAR`)).items.map((s: any) => s.id)).toEqual([on.id]);
      expect((await get(`q=0999000`)).items.map((s: any) => s.id)).toEqual([off.id]);
      const online = (await get(`q=${tag}&online=true`)).items;
      expect(online.map((s: any) => s.id)).toEqual([on.id]);
      expect(online[0]).toMatchObject({ online: true, usage: { seconds: 60, bytes: 4096 } });
      expect((await get(`q=${tag}&online=false`)).items.map((s: any) => s.id)).toEqual([off.id]);
      expect((await get(`q=${tag}&expiringInDays=3`)).items.map((s: any) => s.id)).toEqual([off.id]);
      expect((await get(`q=${tag}&status=EXPIRED`)).items).toEqual([]);
      expect((await get(`q=${tag}&limit=1`)).nextCursor).not.toBeNull();
      expect((await t.call('GET', '/subscribers?status=bogus', { token: adminA.token })).status).toBe(400);
      const sum = (await t.call('GET', '/subscribers/summary', { token: adminA.token })).body;
      expect(sum.total).toBe(sum.pending + sum.active + sum.expired + sum.disabled);
      expect(sum.online).toBeGreaterThanOrEqual(1);
      expect(sum.expiringIn3Days).toBeGreaterThanOrEqual(1);
      expect((await t.call('GET', '/subscribers/summary', { token: adminB.token })).body).toMatchObject({ total: 0, online: 0 });
      await renew(adminA.token, on.id);
      const detail = (await t.call('GET', `/subscribers/${on.id}`, { token: adminA.token })).body;
      expect(detail.recentSessions).toHaveLength(1);
      expect(detail.renewals).toHaveLength(2);
      expect(detail.renewals[0]).toMatchObject({ amount: '-1000.00', periods: 1, planCode: 'HOME' });
      expect(JSON.stringify(detail)).not.toMatch(/Cleartext|password/i);
      const sessions = (await t.call('GET', `/sessions?username=${on.username}`, { token: adminA.token })).body.items;
      expect(sessions).toHaveLength(1);
      expect(sessions[0].planCode).toBe('HOME');
    });
  });
});
