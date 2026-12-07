import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

describe.skipIf(!TEST_DB_URL)('importing subscribers from a CSV', () => {
  let t: TestApp;
  let tenant: { id: string };
  let admin: { token: string };
  let plan: any;
  let n = 0;
  const u = (s: string) => `${s}${Date.now() % 1_000_000}${++n}`;

  beforeAll(async () => {
    t = await startTestApp('radius_api_subimport_test');
    tenant = await t.tenant('subimport');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: tenant.id });
    plan = await t.plan(admin.token, { code: 'IMP10', price: '1000', validitySeconds: 30 * 86_400, dataMiB: 1000 });
    await t.plan(admin.token, { code: 'IMP20', price: '2000', validitySeconds: 30 * 86_400 });
  }, 180_000);
  afterAll(() => t?.close());

  const run = (csv: string, o: Record<string, unknown> = {}, token = admin.token) => t.call('POST', '/subscribers/import', { token, body: { csv, ...o } });
  const count = () => t.db.subscriber.count({ where: { tenantId: tenant.id } });
  const FUTURE = `${new Date().getUTCFullYear() + 2}-06-30`;

  it('checks a file and writes nothing unless told to', async () => {
    const a = u('ima');
    const before = await count();
    const res = await run(`username,name,plan\n${a},Ali,IMP10\n`);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ dryRun: true, fileError: null, summary: { rows: 1, ok: 1, failed: 0 } });
    expect(await count()).toBe(before);
    expect(await t.db.radcheck.count({ where: { username: a } })).toBe(0);
  });

  it('imports with a date, a balance, a group and a generated password', async () => {
    const [active, past, debtor, pending] = [u('act'), u('past'), u('debt'), u('pend')];
    const csv = [
      'Username;Full Name;Plan;Expires;Balance;Group;Phone;Service;Static IP;MAC',
      `${active};Active One;IMP10;${FUTURE};250.50;Omdurman;0912345678;PPPOE;10.9.0.7;aa-bb-cc-dd-ee-01`,
      `${past};Lapsed Two;imp20;01/01/2020;;Omdurman;;;;`,
      `${debtor};Debtor Three;IMP10;${FUTURE};-300;North;;HOTSPOT;;`,
      `${pending};Pending Four;IMP10;;;;;;;`,
    ].join('\n');
    const dry = await run(csv, { createGroups: true });
    expect(dry.body.summary).toMatchObject({ rows: 4, ok: 4, failed: 0, newGroups: ['North', 'Omdurman'], withBalance: 2, generatedPasswords: 4 });
    expect(await t.db.subscriber.count({ where: { username: active } })).toBe(0);

    const res = await run(csv, { createGroups: true, dryRun: false });
    expect(res.status).toBe(201);
    expect(res.body.summary).toMatchObject({ ok: 4, failed: 0, generatedPasswords: 4 });
    expect(res.body.rows.every((r: any) => typeof r.password === 'string' && r.password.length >= 6)).toBe(true);

    const subs = Object.fromEntries((await t.db.subscriber.findMany({ where: { username: { in: [active, past, debtor, pending] } } })).map((s) => [s.username, s]));
    expect(subs[active]).toMatchObject({ status: 'ACTIVE', fullName: 'Active One', phone: '0912345678', staticIp: '10.9.0.7', boundMac: 'AA:BB:CC:DD:EE:01', service: 'PPPOE' });
    expect(subs[active]!.balance.toFixed(2)).toBe('250.50');
    expect(subs[active]!.expiresAt!.toISOString()).toBe(new Date(`${FUTURE}T22:00:00Z`).toISOString()); // the end of that day in Khartoum
    expect(subs[past]).toMatchObject({ status: 'EXPIRED', planId: (await t.db.plan.findFirstOrThrow({ where: { tenantId: tenant.id, code: 'IMP20' } })).id });
    expect(subs[debtor]).toMatchObject({ status: 'ACTIVE', service: 'HOTSPOT' });
    expect(subs[debtor]!.debtSince).not.toBeNull();
    expect(subs[pending]).toMatchObject({ status: 'PENDING', expiresAt: null });
    expect(subs[active]!.groupId).toBe(subs[past]!.groupId);
    expect(subs[active]!.groupId).not.toBe(subs[debtor]!.groupId);

    // They can sign in as they would have: a password, the plan's group, an end date, and closed when not paid.
    const checks = async (name: string) => Object.fromEntries((await t.db.radcheck.findMany({ where: { username: name } })).map((c) => [c.attribute, c.value]));
    expect(Object.keys(await checks(active))).toEqual(expect.arrayContaining(['Cleartext-Password', 'Expiration']));
    expect((await checks(active))['Auth-Type']).toBeUndefined();
    expect((await checks(past))['Auth-Type']).toBe('Reject');
    expect((await checks(pending))['Auth-Type']).toBe('Reject');
    expect((await t.db.radusergroup.findMany({ where: { username: active } })).map((g) => g.groupname)).toEqual([plan.id ? (await t.db.plan.findUniqueOrThrow({ where: { id: plan.id } })).radiusGroup : '']);

    // The opening balances are in the customer's ledger, and nobody was charged.
    const entries = await t.db.subscriberEntry.findMany({ where: { subscriberId: { in: [subs[active]!.id, subs[debtor]!.id] } }, orderBy: { amount: 'desc' } });
    expect(entries.map((e) => [e.kind, e.amount.toFixed(2)])).toEqual([['TOPUP', '250.50'], ['DEBT', '-300.00']]);
    expect(await t.db.transaction.count({ where: { subscriberId: { in: Object.values(subs).map((s) => s.id) } } })).toBe(0);
  });

  it('keeps a given password, and says which rows failed and why, importing the rest', async () => {
    const [good, dup, taken] = [u('good'), u('dupe'), u('take')];
    await run(`username,name,plan\n${taken},First,IMP10\n`, { dryRun: false });
    const csv = [
      'username,name,plan,password,expires,balance,service,mac',
      `${good},Good,IMP10,secret123,${FUTURE},,,`,
      `${dup},Dup A,IMP10,,,,,`,
      `${dup},Dup B,IMP10,,,,,`,
      `${taken},Taken,IMP10,,,,,`,
      'Bad Name,X,IMP10,,,,,',
      `${u('np')},No plan,NOPE,,,,,`,
      `${u('bp')},Bad pass,IMP10,abc,,,,`,
      `${u('be')},Bad expiry,IMP10,,31-12-2026,,,`,
      `${u('bb')},Bad balance,IMP10,,,12.345,,`,
      `${u('bs')},Bad service,IMP10,,,,FIBER,`,
      `${u('bm')},Bad mac,IMP10,,,,,nope`,
      `${u('nm')},,IMP10,,,,,`,
    ].join('\r\n');
    const res = await run(csv, { dryRun: false });
    expect(res.body.rows.map((r: any) => r.error?.code ?? 'OK')).toEqual([
      'OK', 'OK', 'DUPLICATE_IN_FILE', 'USERNAME_TAKEN', 'INVALID_USERNAME', 'PLAN_NOT_FOUND', 'INVALID_PASSWORD', 'INVALID_EXPIRY', 'INVALID_BALANCE', 'INVALID_SERVICE', 'INVALID_MAC', 'INVALID_NAME',
    ]);
    expect(res.body.rows.map((r: any) => r.row)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]); // the file's own line numbers
    expect(res.body.summary).toMatchObject({ rows: 12, ok: 2, failed: 10 });
    expect(res.body.rows[0].password).toBeUndefined(); // one that was given is not echoed back
    expect((await t.db.radcheck.findFirstOrThrow({ where: { username: good, attribute: 'Cleartext-Password' } })).value).toBe('secret123');
    expect(await t.db.subscriber.count({ where: { username: dup } })).toBe(1);
  });

  it('refuses the same file twice, row by row, instead of creating anyone again', async () => {
    const a = u('twice');
    const csv = `username,name,plan\n${a},Once,IMP10\n`;
    expect((await run(csv, { dryRun: false })).body.summary.ok).toBe(1);
    const again = await run(csv, { dryRun: false });
    expect(again.body.summary).toMatchObject({ ok: 0, failed: 1 });
    expect(again.body.rows[0].error.code).toBe('USERNAME_TAKEN');
    expect(await t.db.subscriber.count({ where: { username: a } })).toBe(1);
  });

  it('needs a group to exist unless asked to create it, and uses the default plan for rows without one', async () => {
    const [a, b] = [u('grp'), u('dfl')];
    const res = await run(`username,name,group\n${a},A,Nowhere\n${b},B,\n`, { planId: plan.id });
    expect(res.body.rows.map((r: any) => r.error?.code ?? 'OK')).toEqual(['GROUP_NOT_FOUND', 'OK']);
    expect((await run(`username,name\n${a},A\n`)).body.rows[0].error.code).toBe('PLAN_NOT_FOUND'); // no plan column and no default
  });

  it('refuses a file it cannot use, with a reason, and a plan or reseller that is not the provider\'s', async () => {
    expect((await run('name,plan\nA,IMP10\n')).body.fileError.code).toBe('CSV_MISSING_COLUMNS');
    expect((await run('username,name\n"x,y\n')).body.fileError.code).toBe('CSV_UNREADABLE');
    expect((await run('username,name\n')).body.summary).toMatchObject({ rows: 0 });
    const other = await t.user({ role: 'TENANT_ADMIN', tenantId: (await t.tenant('subimport-other')).id });
    const foreign = await t.plan(other.token, { code: 'FOREIGN', price: '10', validitySeconds: 86_400 });
    expect((await run('username,name\nzz1,Z\n', { planId: foreign.id })).body.fileError.code).toBe('PLAN_NOT_FOUND');
    expect((await run('username,name,plan\nzz1,Z,FOREIGN\n')).body.rows[0].error.code).toBe('PLAN_NOT_FOUND');
    expect((await run('username,name\nzz1,Z\n', { planId: plan.id, resellerId: '00000000-0000-4000-8000-000000000000' })).body.fileError.code).toBe('RESELLER_NOT_FOUND');
    expect((await run('username,name\nzz1,Z\n', { csv: undefined })).status).toBe(400);
  });

  it('hands the customers to a reseller when asked, and is for admins only', async () => {
    const r = await t.reseller({ tenantId: tenant.id, balance: '0' });
    const a = u('rs');
    await run(`username,name,plan\n${a},R,IMP10\n`, { resellerId: r.id, dryRun: false });
    expect((await t.db.subscriber.findFirstOrThrow({ where: { username: a } })).resellerId).toBe(r.id);
    expect((await run('username,name\nq,Q\n', {}, r.token)).status).toBe(403);
  });
});
