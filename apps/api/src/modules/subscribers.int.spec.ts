import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { enforceSubscriberQuota, expireSubscribers, purgeExpiredSubscribers, suspendDebtors } from '@app/radius';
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
    it('deletes only when offline, and moves it to the trash with the login closed', async () => {
      const dev = await t.call('POST', '/nas', { token: adminA.token, body: { shortname: 'R2', tunnelIp: '10.200.9.3', wgPublicKey: `${'C'.repeat(43)}=` } });
      const { id, username } = (await create(adminA.token)).body.subscriber;
      await accounting(username, dev.body.tunnelIp);
      const busy = await t.call('DELETE', `/subscribers/${id}`, { token: adminA.token });
      expect(busy.status).toBe(409);
      expect(busy.body.code).toBe('SUBSCRIBER_ONLINE');
      const q = await t.call('POST', `/subscribers/${id}/disconnect`, { token: adminA.token });
      expect(q.body.queued).toBe(1);
      await t.db.$executeRawUnsafe(`UPDATE radacct SET acctstoptime = now() WHERE username = $1`, username);
      expect((await t.call('DELETE', `/subscribers/${id}`, { token: adminA.token })).body).toEqual({ deleted: true, inTrash: true });
      expect((await login(username)).check.find((r) => r.attribute === 'Auth-Type')?.value).toBe('Reject');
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

  describe('setting the end date by hand', () => {
    it('opens a never-paid account, closes one in the past, and refuses a disabled one', async () => {
      const pending = (await create(adminA.token, { activate: false }, null)).body.subscriber;
      const future = new Date(Date.now() + 10 * 86_400_000).toISOString();
      const opened = await t.call('POST', `/subscribers/${pending.id}/expiry`, { token: adminA.token, body: { expiresAt: future } });
      expect(opened.body).toMatchObject({ status: 'ACTIVE', daysLeft: 10 });
      expect((await login(pending.username)).check.find((r) => r.attribute === 'Auth-Type')).toBeUndefined();
      expect(await t.db.transaction.count({ where: { subscriberId: pending.id } })).toBe(0); // free
      const closed = await t.call('POST', `/subscribers/${pending.id}/expiry`, { token: adminA.token, body: { expiresAt: new Date(Date.now() - 1000).toISOString() } });
      expect(closed.body.status).toBe('EXPIRED');
      expect((await login(pending.username)).check.find((r) => r.attribute === 'Auth-Type')?.value).toBe('Reject');
      await t.call('POST', `/subscribers/${pending.id}/disable`, { token: adminA.token });
      expect((await t.call('POST', `/subscribers/${pending.id}/expiry`, { token: adminA.token, body: { expiresAt: future } })).body.code).toBe('SUBSCRIBER_DISABLED');
      expect((await t.call('POST', `/subscribers/${pending.id}/expiry`, { token: adminA.token, body: { expiresAt: 'soon' } })).status).toBe(400);
    });
    it('is for admins only', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '50000' });
      const mine = (await create(r.token)).body.subscriber;
      expect((await t.call('POST', `/subscribers/${mine.id}/expiry`, { token: r.token, body: { expiresAt: new Date(Date.now() + 86_400_000).toISOString() } })).status).toBe(403);
    });
    it('hands a customer to a reseller and back', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '50000' });
      const { id } = (await create(adminA.token)).body.subscriber;
      expect((await t.call('PATCH', `/subscribers/${id}`, { token: adminA.token, body: { resellerId: r.id } })).body).toMatchObject({ resellerId: r.id });
      expect((await t.call('GET', `/subscribers/${id}`, { token: r.token })).status).toBe(200);
      expect((await t.call('PATCH', `/subscribers/${id}`, { token: adminA.token, body: { resellerId: null } })).body.resellerId).toBeNull();
      expect((await t.call('GET', `/subscribers/${id}`, { token: r.token })).status).toBe(404);
      expect((await t.call('PATCH', `/subscribers/${id}`, { token: adminA.token, body: { resellerId: (await t.reseller({ tenantId: tenantB.id })).id } })).status).toBe(404);
      expect((await t.call('PATCH', `/subscribers/${id}`, { token: r.token, body: { resellerId: r.id } })).status).toBe(404);
    });
  });

  describe('bulk actions', () => {
    const bulk = (token: string, body: Record<string, unknown>, k?: string) => t.call('POST', '/subscribers/bulk', { token, headers: k ? { 'idempotency-key': k } : {}, body });
    const make = async (n: number, o: Record<string, unknown> = {}) => {
      const out: any[] = [];
      for (let i = 0; i < n; i++) out.push((await create(adminA.token, o)).body.subscriber);
      return out;
    };

    it('renews many, reports each, and a retry charges nothing more', async () => {
      const subs = await make(3);
      const ids = subs.map((s) => s.id);
      const k = key();
      const res = await bulk(adminA.token, { action: 'renew', ids, periods: 2 }, k);
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ action: 'renew', requested: 3, succeeded: 3, failed: 0 });
      expect(res.body.results.map((r: any) => r.username).sort((a: string, b: string) => a.localeCompare(b))).toEqual(subs.map((s) => s.username).sort((a: string, b: string) => a.localeCompare(b)));
      for (const id of ids) expect(await t.db.transaction.count({ where: { subscriberId: id } })).toBe(2);
      const again = await bulk(adminA.token, { action: 'renew', ids, periods: 2 }, k);
      expect(again.body.succeeded).toBe(3);
      for (const id of ids) expect(await t.db.transaction.count({ where: { subscriberId: id } })).toBe(2);
      expect((await bulk(adminA.token, { action: 'renew', ids })).status).toBe(400); // no key
    });
    it('reports the ones that fail and does the rest', async () => {
      const [a, b] = await make(2);
      await t.call('POST', `/subscribers/${b.id}/disable`, { token: adminA.token });
      const stranger = (await create(adminA.token)).body.subscriber;
      const res = await bulk(adminB.token, { action: 'disable', ids: [stranger.id] });
      expect(res.body).toMatchObject({ succeeded: 0, failed: 1 });
      expect(res.body.results[0]).toMatchObject({ ok: false, code: 'NOT_FOUND' });
      const mixed = await bulk(adminA.token, { action: 'renew', ids: [a.id, b.id, '00000000-0000-4000-8000-000000000000'] }, key());
      expect(mixed.body).toMatchObject({ requested: 3, succeeded: 1, failed: 2 });
      expect(mixed.body.results.find((r: any) => r.id === b.id)).toMatchObject({ ok: false, code: 'SUBSCRIBER_DISABLED' });
      expect(mixed.body.results[2]).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    });
    it('a reseller\'s wallet runs out part-way: the rest fail with 402 and nothing is half done', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '2500', creditLimit: '0' });
      const subs: any[] = [];
      for (let i = 0; i < 3; i++) subs.push((await create(r.token)).body.subscriber); // 3 x 1000 > 2500: the third creation fails
      const made = subs.filter((s) => s);
      expect(made.length).toBe(2);
      const res = await bulk(r.token, { action: 'renew', ids: made.map((s) => s.id) }, key()); // 500 left: both fail
      expect(res.body).toMatchObject({ succeeded: 0, failed: 2 });
      expect(res.body.results[0].code).toBe('WALLET_INSUFFICIENT');
    });
    it('disables and enables, changes plan, moves to a reseller, sets the date and disconnects', async () => {
      const subs = await make(2);
      const ids = subs.map((s) => s.id);
      expect((await bulk(adminA.token, { action: 'disable', ids })).body.succeeded).toBe(2);
      expect((await t.db.subscriber.findMany({ where: { id: { in: ids } } })).every((s) => s.status === 'DISABLED')).toBe(true);
      expect((await bulk(adminA.token, { action: 'enable', ids })).body.succeeded).toBe(2);
      expect((await bulk(adminA.token, { action: 'changePlan', ids, planId: plan2.id })).body.succeeded).toBe(2);
      expect((await login(subs[0].username)).groups.map((g) => g.groupname)).toEqual([plan2.radiusGroup]);
      const r = await t.reseller({ tenantId: tenantA.id });
      expect((await bulk(adminA.token, { action: 'assignReseller', ids, resellerId: r.id })).body.succeeded).toBe(2);
      expect((await t.db.subscriber.findMany({ where: { id: { in: ids } } })).every((s) => s.resellerId === r.id)).toBe(true);
      const date = new Date(Date.now() + 5 * 86_400_000).toISOString();
      expect((await bulk(adminA.token, { action: 'setExpiry', ids, expiresAt: date })).body.succeeded).toBe(2);
      expect((await t.db.subscriber.findUniqueOrThrow({ where: { id: ids[0] } })).expiresAt?.toISOString()).toBe(date);
      expect((await bulk(adminA.token, { action: 'disconnect', ids })).body.succeeded).toBe(2);
    });
    it('deletes many, but not one that is online', async () => {
      const dev = await t.call('POST', '/nas', { token: adminA.token, body: { shortname: 'R4', tunnelIp: '10.200.9.5', wgPublicKey: `${'E'.repeat(43)}=` } });
      const [gone, busy] = await make(2);
      await accounting(busy.username, dev.body.tunnelIp);
      const res = await bulk(adminA.token, { action: 'delete', ids: [gone.id, busy.id] });
      expect(res.body).toMatchObject({ succeeded: 1, failed: 1 });
      expect(res.body.results.find((r: any) => r.id === busy.id).code).toBe('SUBSCRIBER_ONLINE');
      expect((await t.db.subscriber.findUniqueOrThrow({ where: { id: gone.id } })).status).toBe('TRASHED');
    });
    it('selects by the list filters, and refuses more than 500', async () => {
      const tag = `bf${Date.now() % 100000}`;
      const subs = [];
      for (let i = 0; i < 3; i++) subs.push((await create(adminA.token, { username: `${tag}-${i}` })).body.subscriber);
      const res = await bulk(adminA.token, { action: 'disable', filter: { q: tag, status: 'ACTIVE' } });
      expect(res.body).toMatchObject({ requested: 3, succeeded: 3 });
      expect((await bulk(adminA.token, { action: 'disable', filter: { q: tag, status: 'ACTIVE' } })).body.requested).toBe(0); // none left
      expect((await bulk(adminA.token, { action: 'enable', filter: { q: tag } })).body.succeeded).toBe(3);
      for (const s of subs) expect((await t.db.subscriber.findUniqueOrThrow({ where: { id: s.id } })).status).toBe('ACTIVE');
    });
    it('validates the request', async () => {
      const id = '00000000-0000-4000-8000-000000000000';
      expect((await bulk(adminA.token, { action: 'disable' })).status).toBe(400); // neither ids nor filter
      expect((await bulk(adminA.token, { action: 'disable', ids: [id], filter: {} })).status).toBe(400); // both
      expect((await bulk(adminA.token, { action: 'changePlan', ids: [id] })).status).toBe(400);
      expect((await bulk(adminA.token, { action: 'setExpiry', ids: [id] })).status).toBe(400);
      expect((await bulk(adminA.token, { action: 'assignReseller', ids: [id] })).status).toBe(400);
      expect((await bulk(adminA.token, { action: 'explode', ids: [id] })).status).toBe(400);
      expect((await bulk(adminA.token, { action: 'disable', ids: [] })).status).toBe(400);
      expect((await bulk(adminA.token, { action: 'disable', ids: Array.from({ length: 501 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`) })).status).toBe(400);
    });
    it('lets a reseller renew and disconnect their own, and nothing else', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '50000' });
      const mine = (await create(r.token)).body.subscriber;
      const other = (await create(adminA.token)).body.subscriber;
      const res = await bulk(r.token, { action: 'renew', ids: [mine.id, other.id] }, key());
      expect(res.body).toMatchObject({ succeeded: 1, failed: 1 });
      expect(res.body.results.find((x: any) => x.id === other.id).code).toBe('NOT_FOUND');
      expect((await bulk(r.token, { action: 'disconnect', ids: [mine.id] })).body.succeeded).toBe(1);
      for (const action of ['disable', 'enable', 'delete']) expect((await bulk(r.token, { action, ids: [mine.id] })).status).toBe(403);
      expect((await bulk(r.token, { action: 'changePlan', ids: [mine.id], planId: plan2.id })).status).toBe(403);
    });
  });

  describe('balance and debt', () => {
    const topup = (token: string, id: string, amount: string | number, k = key(), extra: Record<string, unknown> = {}) =>
      t.call('POST', `/subscribers/${id}/balance`, { token, headers: { 'idempotency-key': k }, body: { amount, ...extra } });
    const debt = (token: string, id: string, amount: string | number, k = key()) =>
      t.call('POST', `/subscribers/${id}/debt`, { token, headers: { 'idempotency-key': k }, body: { amount, note: 'on credit' } });
    const fresh = async () => (await create(adminA.token)).body.subscriber;
    const bal = async (id: string) => (await t.call('GET', `/subscribers/${id}`, { token: adminA.token })).body.balance;

    it('starts at zero, takes a top-up, and shows it in the ledger', async () => {
      const sub = await fresh();
      expect(sub.balance).toBe('0.00');
      expect(sub.debtSince).toBeNull();
      const res = await topup(adminA.token, sub.id, '500.50', key(), { note: 'cash at the counter' });
      expect(res.status).toBe(201);
      expect(res.body.entry).toMatchObject({ kind: 'TOPUP', amount: '500.50', balanceAfter: '500.50', note: 'cash at the counter', createdBy: adminA.id });
      expect(res.body.subscriber.balance).toBe('500.50');
      const ledger = (await t.call('GET', `/subscribers/${sub.id}/ledger`, { token: adminA.token })).body;
      expect(ledger).toMatchObject({ balance: '500.50', nextCursor: null });
      expect(ledger.items).toHaveLength(1);
    });
    it('replays a retry, refuses the same key for another amount, and validates', async () => {
      const sub = await fresh();
      const k = key();
      await topup(adminA.token, sub.id, 100, k);
      const again = await topup(adminA.token, sub.id, 100, k);
      expect(again.body.replayed).toBe(true);
      expect(await bal(sub.id)).toBe('100.00');
      expect((await topup(adminA.token, sub.id, 200, k)).body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      for (const bad of [0, '-5', '1.234', 'abc']) expect((await topup(adminA.token, sub.id, bad)).status).toBe(400);
      expect((await t.call('POST', `/subscribers/${sub.id}/balance`, { token: adminA.token, body: { amount: 5 } })).status).toBe(400); // no key
    });
    it('adds up exactly when requests arrive together', async () => {
      const sub = await fresh();
      await Promise.all(Array.from({ length: 8 }, () => topup(adminA.token, sub.id, '12.50')));
      expect(await bal(sub.id)).toBe('100.00');
      expect((await t.call('GET', `/subscribers/${sub.id}/ledger`, { token: adminA.token })).body.items).toHaveLength(8);
    });
    it('records debt (admin only), and a top-up clears it', async () => {
      const sub = await fresh();
      const r = await t.reseller({ tenantId: tenantA.id });
      await t.call('PATCH', `/subscribers/${sub.id}`, { token: adminA.token, body: { resellerId: r.id } });
      expect((await debt(r.token, sub.id, 100)).status).toBe(403);
      const owed = await debt(adminA.token, sub.id, '300');
      expect(owed.body.entry).toMatchObject({ kind: 'DEBT', amount: '-300.00', balanceAfter: '-300.00' });
      expect(owed.body.subscriber.balance).toBe('-300.00');
      const since = owed.body.subscriber.debtSince;
      expect(since).not.toBeNull();
      const part = await topup(adminA.token, sub.id, 100);
      expect(part.body.subscriber).toMatchObject({ balance: '-200.00', debtSince: since }); // still owing, same date
      const cleared = await topup(r.token, sub.id, 250); // the reseller collects it
      expect(cleared.body.subscriber).toMatchObject({ balance: '50.00', debtSince: null });
    });
    it('renews from the balance, and refuses when it is not enough', async () => {
      const sub = await fresh();
      const before = await t.db.transaction.count({ where: { subscriberId: sub.id } });
      const poor = await renew(adminA.token, sub.id, { payWith: 'BALANCE' });
      expect(poor.status).toBe(402);
      expect(poor.body).toMatchObject({ code: 'SUBSCRIBER_BALANCE_INSUFFICIENT', available: '0.00', retailTotal: '1000.00' });
      expect(await t.db.transaction.count({ where: { subscriberId: sub.id } })).toBe(before);
      await topup(adminA.token, sub.id, 1500);
      const k = key();
      const ok = await renew(adminA.token, sub.id, { payWith: 'BALANCE' }, k);
      expect(ok.status).toBe(201);
      expect(ok.body.subscriber.balance).toBe('500.00');
      const entries = (await t.call('GET', `/subscribers/${sub.id}/ledger`, { token: adminA.token })).body.items;
      expect(entries[0]).toMatchObject({ kind: 'RENEWAL', amount: '-1000.00', balanceAfter: '500.00', transactionId: ok.body.transactionId });
      const tx = await t.db.transaction.findUniqueOrThrow({ where: { id: ok.body.transactionId } });
      expect(tx.meta).toMatchObject({ payment: { method: 'BALANCE', balanceAfter: '500.00' } });
      expect((await renew(adminA.token, sub.id, { payWith: 'BALANCE' }, k)).body.replayed).toBe(true); // not charged twice
      expect(await bal(sub.id)).toBe('500.00');
    });
    it('renews on credit when allowed: the shortfall becomes debt', async () => {
      const sub = await fresh();
      await topup(adminA.token, sub.id, 400);
      const res = await renew(adminA.token, sub.id, { payWith: 'BALANCE', allowDebt: true });
      expect(res.body.subscriber).toMatchObject({ balance: '-600.00' });
      expect(res.body.subscriber.debtSince).not.toBeNull();
      expect((await t.call('GET', `/subscribers?debtors=true&q=${sub.username}`, { token: adminA.token })).body.items.map((x: any) => x.id)).toEqual([sub.id]);
      expect((await t.call('GET', `/subscribers?debtors=false&q=${sub.username}`, { token: adminA.token })).body.items).toEqual([]);
    });
    it("a reseller's wallet is still charged when the customer pays from balance, and cash cannot be mixed in", async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '5000', creditLimit: '0', discountPct: '10' });
      const sub = (await create(r.token)).body.subscriber; // wallet 5000 -> 4100
      await topup(r.token, sub.id, 1000);
      const res = await renew(r.token, sub.id, { payWith: 'BALANCE' });
      expect(res.body).toMatchObject({ total: '900.00', balance: '3200.00' });
      expect(res.body.subscriber.balance).toBe('0.00');
      expect((await renew(r.token, sub.id, { payWith: 'BALANCE', tender: { method: 'CASH', received: '1000' } })).status).toBe(400);
    });
    it('a failed renewal from balance leaves the wallet untouched', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '5000', creditLimit: '0' });
      const sub = (await create(r.token)).body.subscriber; // wallet 4000
      expect((await renew(r.token, sub.id, { payWith: 'BALANCE' })).status).toBe(402);
      expect((await t.db.reseller.findUniqueOrThrow({ where: { id: r.id } })).balance.toFixed(2)).toBe('4000.00');
    });
    it('totals in the summary, and entries cannot be edited', async () => {
      const before = (await t.call('GET', '/subscribers/summary', { token: adminB.token })).body;
      expect(before).toMatchObject({ debtors: 0, totalDebt: '0.00', totalCredit: '0.00' });
      const planB = await t.plan(adminB.token, { code: 'BHOME', price: '100' });
      const sub = (await t.call('POST', '/subscribers', { token: adminB.token, headers: { 'idempotency-key': key() }, body: { username: name(), fullName: 'B', planId: planB.id } })).body.subscriber;
      await t.call('POST', `/subscribers/${sub.id}/debt`, { token: adminB.token, headers: { 'idempotency-key': key() }, body: { amount: 70 } });
      const other = (await t.call('POST', '/subscribers', { token: adminB.token, headers: { 'idempotency-key': key() }, body: { username: name(), fullName: 'C', planId: planB.id } })).body.subscriber;
      await t.call('POST', `/subscribers/${other.id}/balance`, { token: adminB.token, headers: { 'idempotency-key': key() }, body: { amount: 30 } });
      expect((await t.call('GET', '/subscribers/summary', { token: adminB.token })).body).toMatchObject({ debtors: 1, totalDebt: '70.00', totalCredit: '30.00' });
      await expect(t.db.subscriberEntry.updateMany({ data: { note: 'tampered' } })).rejects.toThrow(/append-only/);
      await expect(t.db.subscriberEntry.deleteMany({})).rejects.toThrow(/append-only/);
    });
    it("is invisible across tenants and resellers", async () => {
      const sub = await fresh();
      expect((await topup(adminB.token, sub.id, 10)).status).toBe(404);
      expect((await t.call('GET', `/subscribers/${sub.id}/ledger`, { token: adminB.token })).status).toBe(404);
      const r = await t.reseller({ tenantId: tenantA.id });
      expect((await topup(r.token, sub.id, 10)).status).toBe(404);
    });
    it('works in bulk: top-ups for a reseller, debt for an admin, safe to retry', async () => {
      const r = await t.reseller({ tenantId: tenantA.id, balance: '50000' });
      const a = (await create(r.token)).body.subscriber;
      const b = (await create(r.token)).body.subscriber;
      const bulk = (token: string, body: Record<string, unknown>, k?: string) => t.call('POST', '/subscribers/bulk', { token, headers: k ? { 'idempotency-key': k } : {}, body });
      const k = key();
      const res = await bulk(r.token, { action: 'addBalance', ids: [a.id, b.id], amount: '75' }, k);
      expect(res.body).toMatchObject({ succeeded: 2, failed: 0 });
      await bulk(r.token, { action: 'addBalance', ids: [a.id, b.id], amount: '75' }, k);
      expect(await bal(a.id)).toBe('75.00');
      expect((await bulk(r.token, { action: 'addBalance', ids: [a.id], amount: '75' })).status).toBe(400); // no key
      expect((await bulk(r.token, { action: 'addDebt', ids: [a.id], amount: '5' }, key())).status).toBe(403);
      expect((await bulk(adminA.token, { action: 'addDebt', ids: [a.id, b.id], amount: '100' }, key())).body.succeeded).toBe(2);
      expect(await bal(b.id)).toBe('-25.00');
      expect((await bulk(adminA.token, { action: 'addDebt', ids: [a.id] }, key())).status).toBe(400); // no amount
      const renewed = await bulk(adminA.token, { action: 'renew', ids: [a.id, b.id], payWith: 'BALANCE' }, key());
      expect(renewed.body).toMatchObject({ succeeded: 0, failed: 2 });
      expect(renewed.body.results[0].code).toBe('SUBSCRIBER_BALANCE_INSUFFICIENT');
    });
  });

  describe('tenant policies', () => {
    let tenantC: { id: string };
    let adminC: { token: string };
    let planC: any;
    beforeAll(async () => {
      tenantC = await t.tenant('subs-policy');
      adminC = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantC.id });
      planC = await t.plan(adminC.token, { code: 'PC', price: '100', validitySeconds: 30 * 86_400 });
    });
    const settings = (token: string, body?: Record<string, unknown>) => (body ? t.call('PATCH', '/settings/subscribers', { token, body }) : t.call('GET', '/settings/subscribers', { token }));
    const mk = async (o: Record<string, unknown> = {}) =>
      (await t.call('POST', '/subscribers', { token: adminC.token, headers: { 'idempotency-key': key() }, body: { username: name(), fullName: 'P', planId: planC.id, ...o } })).body.subscriber;
    const owe = async (id: string, amount: number, daysAgo: number) => {
      await t.call('POST', `/subscribers/${id}/debt`, { token: adminC.token, headers: { 'idempotency-key': key() }, body: { amount } });
      await t.db.subscriber.update({ where: { id }, data: { debtSince: new Date(Date.now() - daysAgo * 86_400_000) } });
    };

    it('reads defaults, changes only what is sent, and keeps other settings', async () => {
      expect((await settings(adminC.token)).body).toEqual({ expiryHour: null, stopDebtors: { enabled: false, afterDays: 3 }, deleteExpired: { enabled: false, afterMonths: 3 } });
      await t.db.tenant.update({ where: { id: tenantC.id }, data: { settings: { toAccount: 'keep-me' } } });
      const res = await settings(adminC.token, { stopDebtors: { enabled: true } });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ expiryHour: null, stopDebtors: { enabled: true, afterDays: 3 }, deleteExpired: { enabled: false } });
      expect((await settings(adminC.token, { expiryHour: 0, deleteExpired: { afterMonths: 6 } })).body).toMatchObject({ expiryHour: 0, stopDebtors: { enabled: true, afterDays: 3 }, deleteExpired: { enabled: false, afterMonths: 6 } });
      expect((await t.db.tenant.findUniqueOrThrow({ where: { id: tenantC.id } })).settings).toMatchObject({ toAccount: 'keep-me', subscribers: { expiryHour: 0 } });
      expect((await settings(adminC.token, { expiryHour: null })).body.expiryHour).toBeNull();
      expect(await t.db.auditLog.count({ where: { tenantId: tenantC.id, action: 'tenant.subscriber-settings' } })).toBe(3);
    });
    it('validates, and is for admins of that tenant only', async () => {
      for (const bad of [{}, { expiryHour: 24 }, { expiryHour: 1.5 }, { stopDebtors: {} }, { stopDebtors: { afterDays: 0 } }, { deleteExpired: { afterMonths: 25 } }]) expect((await settings(adminC.token, bad)).status).toBe(400);
      const r = await t.reseller({ tenantId: tenantC.id });
      expect((await settings(r.token)).status).toBe(403);
      expect((await settings(r.token, { expiryHour: 1 })).status).toBe(403);
      expect((await settings(adminA.token)).body.stopDebtors.enabled).toBe(false); // another tenant is unaffected
      const root = await t.user({ role: 'SUPER_ADMIN' });
      expect((await t.call('GET', `/settings/subscribers?tenantId=${tenantC.id}`, { token: root.token })).status).toBe(200);
      expect((await t.call('GET', '/settings/subscribers', { token: root.token })).status).toBe(400); // must name a tenant
    });

    it('ends paid periods on the chosen Khartoum hour, rounding up', async () => {
      await settings(adminC.token, { expiryHour: 0 });
      const sub = await mk();
      const ends = new Date(sub.expiresAt);
      const local = new Date(ends.getTime() + 2 * 3_600_000);
      expect([local.getUTCHours(), local.getUTCMinutes(), local.getUTCSeconds()]).toEqual([0, 0, 0]);
      const exact = Date.now() + 30 * 86_400_000;
      expect(ends.getTime()).toBeGreaterThanOrEqual(exact);
      expect(ends.getTime() - exact).toBeLessThan(86_400_000);
      expect((await t.call('POST', `/subscribers/${sub.id}/renew`, { token: adminC.token, headers: { 'idempotency-key': key() }, body: {} })).body.subscriber.expiresAt)
        .toBe(new Date(ends.getTime() + 30 * 86_400_000).toISOString()); // stays on the hour, a period later
      await settings(adminC.token, { expiryHour: null });
    });

    it('suspends debtors after the grace period, cuts them off, and a payment lifts it', async () => {
      await settings(adminC.token, { stopDebtors: { enabled: true, afterDays: 3 } });
      const dev = await t.call('POST', '/nas', { token: adminC.token, body: { shortname: 'RC', tunnelIp: '10.200.9.8', wgPublicKey: `${'F'.repeat(43)}=` } });
      const late = await mk();
      const recent = await mk();
      const fine = await mk();
      await owe(late.id, 50, 4);
      await owe(recent.id, 50, 1);
      await accounting(late.username, dev.body.tunnelIp);
      expect((await t.call('GET', '/settings/subscribers/preview', { token: adminC.token })).body.wouldSuspend).toBe(1);
      expect((await suspendDebtors(t.db)).suspended).toBe(1);
      const got = (await t.call('GET', `/subscribers/${late.id}`, { token: adminC.token })).body;
      expect(got).toMatchObject({ status: 'DISABLED', disabledReason: 'DEBT' });
      expect((await login(late.username)).check.find((r) => r.attribute === 'Auth-Type')?.value).toBe('Reject');
      expect(await t.db.sessionCommand.count({ where: { username: late.username, reason: 'subscriber-debt' } })).toBe(1);
      expect((await t.call('GET', `/subscribers/${recent.id}`, { token: adminC.token })).body.status).toBe('ACTIVE');
      expect((await t.call('GET', `/subscribers/${fine.id}`, { token: adminC.token })).body.status).toBe('ACTIVE');
      expect((await suspendDebtors(t.db)).suspended).toBe(0); // already done
      expect((await t.call('POST', `/subscribers/${late.id}/renew`, { token: adminC.token, headers: { 'idempotency-key': key() }, body: {} })).body.code).toBe('SUBSCRIBER_DISABLED');
      const part = await t.call('POST', `/subscribers/${late.id}/balance`, { token: adminC.token, headers: { 'idempotency-key': key() }, body: { amount: 20 } });
      expect(part.body.subscriber).toMatchObject({ status: 'DISABLED', balance: '-30.00' }); // still owing: stays locked
      const paid = await t.call('POST', `/subscribers/${late.id}/balance`, { token: adminC.token, headers: { 'idempotency-key': key() }, body: { amount: 30 } });
      expect(paid.body.subscriber).toMatchObject({ status: 'ACTIVE', balance: '0.00', disabledReason: null });
      expect((await login(late.username)).check.find((r) => r.attribute === 'Auth-Type')).toBeUndefined();
      await settings(adminC.token, { stopDebtors: { enabled: false } });
    });
    it('does nothing when the policy is off, and never lifts an admin\'s lock by a payment', async () => {
      const sub = await mk();
      await owe(sub.id, 10, 30);
      expect((await suspendDebtors(t.db)).suspended).toBe(0);
      expect((await t.call('GET', `/subscribers/${sub.id}`, { token: adminC.token })).body.status).toBe('ACTIVE');
      await t.call('POST', `/subscribers/${sub.id}/disable`, { token: adminC.token });
      expect((await t.call('GET', `/subscribers/${sub.id}`, { token: adminC.token })).body.disabledReason).toBe('ADMIN');
      await t.call('POST', `/subscribers/${sub.id}/balance`, { token: adminC.token, headers: { 'idempotency-key': key() }, body: { amount: 100 } });
      expect((await t.call('GET', `/subscribers/${sub.id}`, { token: adminC.token })).body.status).toBe('DISABLED');
    });
    it('manual enabling of a suspended debtor restarts the grace period', async () => {
      await settings(adminC.token, { stopDebtors: { enabled: true, afterDays: 2 } });
      const sub = await mk();
      await owe(sub.id, 40, 5);
      await suspendDebtors(t.db);
      const enabled = (await t.call('POST', `/subscribers/${sub.id}/enable`, { token: adminC.token })).body;
      expect(enabled).toMatchObject({ status: 'ACTIVE', disabledReason: null });
      expect(Date.now() - new Date(enabled.debtSince).getTime()).toBeLessThan(60_000);
      expect((await suspendDebtors(t.db)).suspended).toBe(0); // not again at once
      await settings(adminC.token, { stopDebtors: { enabled: false } });
    });

    it('deletes long-expired accounts, keeps debtors and recent ones, and keeps the ledgers', async () => {
      await settings(adminC.token, { deleteExpired: { enabled: true, afterMonths: 3 } });
      const old = await mk();
      const oldDebtor = await mk();
      const recent = await mk();
      const active = await mk();
      const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
      for (const [s, days] of [[old, 120], [oldDebtor, 120], [recent, 20]] as const) await t.db.subscriber.update({ where: { id: s.id }, data: { status: 'EXPIRED', expiresAt: ago(days) } });
      await t.call('POST', `/subscribers/${oldDebtor.id}/debt`, { token: adminC.token, headers: { 'idempotency-key': key() }, body: { amount: 5 } });
      expect((await t.call('GET', '/settings/subscribers/preview', { token: adminC.token })).body.wouldDelete).toBe(1);
      expect((await purgeExpiredSubscribers(t.db)).deleted).toBe(1);
      expect(await t.db.subscriber.count({ where: { id: old.id } })).toBe(0);
      expect((await login(old.username)).check).toEqual([]);
      for (const kept of [oldDebtor, recent, active]) expect(await t.db.subscriber.count({ where: { id: kept.id } })).toBe(1);
      expect(await t.db.transaction.count({ where: { subscriberId: old.id } })).toBe(1); // the ledger stays
      const audit = await t.db.auditLog.findFirstOrThrow({ where: { tenantId: tenantC.id, action: 'subscriber.purge-expired' } });
      expect(audit.meta).toMatchObject({ count: 1, usernames: [old.username] });
      await settings(adminC.token, { deleteExpired: { enabled: false } });
      expect((await purgeExpiredSubscribers(t.db)).deleted).toBe(0);
    });
  });

  describe('usage and quota', () => {
    const MIB = 1048576;
    const one = async (planId = plan.id) => (await create(adminA.token, { planId })).body.subscriber;
    const post = (token: string, id: string, path: 'usage' | 'quota', body: Record<string, unknown>, key = `uq-${Math.random()}`) => t.call('POST', `/subscribers/${id}/${path}`, { token, headers: { 'idempotency-key': key }, body });
    const openSession = (username: string, ip: string, octets: number, seconds = 600) =>
      t.db.$executeRawUnsafe(
        `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime, acctinputoctets, acctoutputoctets, acctsessiontime) VALUES ($1, $1, $2, $3::inet, now() - interval '10 minutes', now() - interval '1 minute', $4, 0, $5)`,
        `q-${Math.random()}`, username, ip, octets, seconds,
      );

    it('shows what is left of the plan caps', async () => {
      const sub = await one(); // HOME: 1000 MiB, no time cap
      expect(sub.quota).toEqual({
        data: { capBytes: 1000 * MIB, usedBytes: 0, remainingBytes: 1000 * MIB },
        time: { capSeconds: null, usedSeconds: 0, remainingSeconds: null },
      });
    });
    it('adds consumption by hand, or sets it exactly, and the counters FreeRADIUS reads follow', async () => {
      const sub = await one();
      const added = await post(adminA.token, sub.id, 'usage', { usedMiB: 300 });
      expect(added.status).toBe(201);
      expect(added.body.quota.data).toMatchObject({ usedBytes: 300 * MIB, remainingBytes: 700 * MIB });
      await post(adminA.token, sub.id, 'usage', { mode: 'add', usedMiB: 200, usedSeconds: 90 });
      expect(await t.db.voucherUsage.findUniqueOrThrow({ where: { username: sub.username } })).toMatchObject({ closedOctets: BigInt(500 * MIB), closedSeconds: 90 });
      const set = await post(adminA.token, sub.id, 'usage', { mode: 'set', usedMiB: 100 }); // seconds untouched
      expect(set.body.quota.data.usedBytes).toBe(100 * MIB);
      expect(await t.db.voucherUsage.findUniqueOrThrow({ where: { username: sub.username } })).toMatchObject({ closedOctets: BigInt(100 * MIB), closedSeconds: 90 });
      const audit = await t.db.auditLog.findFirstOrThrow({ where: { entityId: sub.id, action: 'subscriber.usage' }, orderBy: { createdAt: 'desc' } });
      expect(audit.meta).toMatchObject({ mode: 'set', usedMiB: 100, before: { bytes: 500 * MIB, seconds: 90 } });
    });
    it('grants extra quota that can exceed the cap, and a renewal takes it away again', async () => {
      const sub = await one();
      await post(adminA.token, sub.id, 'usage', { usedMiB: 900 });
      const granted = await post(adminA.token, sub.id, 'quota', { extraMiB: 500 });
      expect(granted.body.quota.data).toMatchObject({ usedBytes: 400 * MIB, remainingBytes: 600 * MIB });
      const more = await post(adminA.token, sub.id, 'quota', { extraMiB: 1000 });
      expect(more.body.quota.data).toMatchObject({ usedBytes: 0, remainingBytes: 1600 * MIB }); // 900 used, 1500 granted: more than the plan's 1000
      await renew(adminA.token, sub.id);
      expect((await t.call('GET', `/subscribers/${sub.id}`, { token: adminA.token })).body.quota.data).toMatchObject({ usedBytes: 0, remainingBytes: 1000 * MIB });
    });
    it('handles a time-capped plan', async () => {
      const timed = await t.plan(adminA.token, { code: 'TIMED', price: '10', uptimeSeconds: 3600, dataMiB: null });
      const sub = await one(timed.id);
      const res = await post(adminA.token, sub.id, 'usage', { usedSeconds: 1000 });
      expect(res.body.quota.time).toEqual({ capSeconds: 3600, usedSeconds: 1000, remainingSeconds: 2600 });
      expect((await post(adminA.token, sub.id, 'quota', { extraSeconds: 600 })).body.quota.time.remainingSeconds).toBe(3200);
    });
    it('validates, is admin only, and stays inside the tenant', async () => {
      const sub = await one();
      for (const bad of [{}, { usedMiB: -1 }, { usedMiB: 1.5 }, { mode: 'multiply', usedMiB: 1 }]) expect((await post(adminA.token, sub.id, 'usage', bad)).status).toBe(400);
      expect((await post(adminA.token, sub.id, 'quota', {})).status).toBe(400);
      const r = await t.reseller({ tenantId: tenantA.id });
      expect((await post(r.token, sub.id, 'usage', { usedMiB: 1 })).status).toBe(403);
      expect((await post(r.token, sub.id, 'quota', { extraMiB: 1 })).status).toBe(403);
      expect((await post(adminB.token, sub.id, 'usage', { usedMiB: 1 })).status).toBe(404);
    });
    it('disconnects a subscriber whose open session has used up the cap, and leaves the others alone', async () => {
      const dev = await t.call('POST', '/nas', { token: adminA.token, body: { shortname: 'RQ', tunnelIp: '10.200.9.9', wgPublicKey: `${'G'.repeat(43)}=` } });
      const over = await one();
      const under = await one();
      await post(adminA.token, over.id, 'usage', { usedMiB: 900 });
      await openSession(over.username, dev.body.tunnelIp, 150 * MIB); // 900 closed + 150 open > 1000
      await openSession(under.username, dev.body.tunnelIp, 150 * MIB); // 150 < 1000
      const timed = await t.plan(adminA.token, { code: 'TIMED2', price: '10', uptimeSeconds: 3600, dataMiB: null });
      const slow = await one(timed.id);
      await post(adminA.token, slow.id, 'usage', { usedSeconds: 3000 });
      await openSession(slow.username, dev.body.tunnelIp, 1, 700); // 3000 + 700 > 3600
      expect((await enforceSubscriberQuota(t.db)).disconnected).toBe(2);
      expect(await t.db.sessionCommand.count({ where: { username: over.username, reason: 'quota-exhausted' } })).toBe(1);
      expect(await t.db.sessionCommand.count({ where: { username: slow.username, reason: 'quota-exhausted' } })).toBe(1);
      expect(await t.db.sessionCommand.count({ where: { username: under.username, reason: 'quota-exhausted' } })).toBe(0);
      expect((await enforceSubscriberQuota(t.db)).disconnected).toBe(0); // already waiting
    });
  });
});
