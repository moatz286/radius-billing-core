import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

const WG = (n: number) => `${String(n).padStart(43, 'G')}=`;
let n = 0;
const body = (o: Record<string, unknown> = {}) => ({ shortname: `Mast ${++n}`, tunnelIp: `10.200.8.${n + 1}`, wgPublicKey: WG(300 + n), ...o });

describe.skipIf(!TEST_DB_URL)('device groups and map', () => {
  let t: TestApp;
  let a: { id: string };
  let admin: { token: string };
  let otherAdmin: { token: string };
  let reseller: { token: string };

  beforeAll(async () => {
    t = await startTestApp('radius_api_devgroups_test');
    a = await t.tenant('devgroups');
    const b = await t.tenant('devgroups-other');
    admin = await t.user({ role: 'TENANT_ADMIN', tenantId: a.id });
    otherAdmin = await t.user({ role: 'TENANT_ADMIN', tenantId: b.id });
    reseller = await t.reseller({ tenantId: a.id, balance: '100' });
  }, 180_000);
  afterAll(() => t?.close());

  const group = async (name: string, token = admin.token) => (await t.call('POST', '/nas-groups', { token, body: { name } })).body;
  const make = async (o: Record<string, unknown> = {}, token = admin.token) => (await t.call('POST', '/nas', { token, body: body(o) })).body;

  it('creates, lists with device counts, renames, rejects a duplicate and is admin-only', async () => {
    const g = await group('East');
    expect(g).toMatchObject({ name: 'East', devices: 0 });
    expect((await t.call('POST', '/nas-groups', { token: admin.token, body: { name: 'East' } })).status).toBe(409);
    await make({ groupId: g.id });
    expect((await t.call('GET', '/nas-groups', { token: admin.token })).body.find((x: any) => x.id === g.id)).toMatchObject({ devices: 1 });
    expect((await t.call('PATCH', `/nas-groups/${g.id}`, { token: admin.token, body: { name: 'East side', notes: 'n' } })).body).toMatchObject({ name: 'East side', devices: 1 });
    expect((await t.call('GET', '/nas-groups', { token: reseller.token })).status).toBe(403);
    expect((await t.call('GET', '/nas-groups', { token: otherAdmin.token })).body.map((x: any) => x.id)).not.toContain(g.id);
    expect((await t.call('DELETE', `/nas-groups/${g.id}`, { token: otherAdmin.token })).status).toBe(404);
  });

  it('puts a device in a group on create and PATCH, filters by it, and releases devices when the group goes', async () => {
    const g = await group('Hills');
    const d = await make({ groupId: g.id });
    expect(d).toMatchObject({ groupId: g.id, groupName: 'Hills' });
    const free = await make();
    expect(free.groupId).toBeNull();
    expect((await t.call('PATCH', `/nas/${free.id}`, { token: admin.token, body: { groupId: g.id } })).body.groupName).toBe('Hills');
    const inGroup = (await t.call('GET', `/nas?groupId=${g.id}`, { token: admin.token })).body;
    expect(inGroup.map((x: any) => x.id).sort((x: number, y: number) => x - y)).toEqual([d.id, free.id].sort((x, y) => x - y));
    const loose = await make();
    expect((await t.call('GET', '/nas?ungrouped=true', { token: admin.token })).body.map((x: any) => x.id)).toContain(loose.id);
    expect((await t.call('GET', '/nas?ungrouped=true', { token: admin.token })).body.map((x: any) => x.id)).not.toContain(d.id);
    expect((await t.call('PATCH', `/nas/${free.id}`, { token: admin.token, body: { groupId: null } })).body.groupId).toBeNull();
    const res = await t.call('DELETE', `/nas-groups/${g.id}`, { token: admin.token });
    expect(res.body).toEqual({ deleted: true, released: 1 });
    expect((await t.call('GET', `/nas/${d.id}`, { token: admin.token })).body).toMatchObject({ groupId: null, groupName: null });
  });

  it('refuses another provider\'s group', async () => {
    const theirs = await group('Theirs', otherAdmin.token);
    expect((await t.call('POST', '/nas', { token: admin.token, body: body({ groupId: theirs.id }) })).status).toBe(404);
    const d = await make();
    expect((await t.call('PATCH', `/nas/${d.id}`, { token: admin.token, body: { groupId: theirs.id } })).status).toBe(404);
  });

  it('keeps a device\'s location: both coordinates or neither, within the earth', async () => {
    const d = await make({ latitude: 15.5007, longitude: 32.5599, address: 'Khartoum, tower 3' });
    expect(d).toMatchObject({ latitude: 15.5007, longitude: 32.5599, address: 'Khartoum, tower 3' });
    for (const bad of [{ latitude: 15 }, { longitude: 32 }, { latitude: 91, longitude: 0 }, { latitude: 0, longitude: 181 }]) {
      expect((await t.call('POST', '/nas', { token: admin.token, body: body(bad) })).status).toBe(400);
    }
    expect((await t.call('PATCH', `/nas/${d.id}`, { token: admin.token, body: { latitude: 10 } })).status).toBe(400);
    expect((await t.call('PATCH', `/nas/${d.id}`, { token: admin.token, body: { latitude: 10, longitude: null } })).status).toBe(400);
    expect((await t.call('PATCH', `/nas/${d.id}`, { token: admin.token, body: { latitude: 10, longitude: 20 } })).body).toMatchObject({ latitude: 10, longitude: 20 });
    expect((await t.call('PATCH', `/nas/${d.id}`, { token: admin.token, body: { latitude: null, longitude: null } })).body).toMatchObject({ latitude: null, longitude: null });
    await expect(t.db.nasDevice.update({ where: { id: d.id }, data: { latitude: 5, longitude: null } })).rejects.toThrow(/location_both_or_none/);
  });

  it('serves the map: placed devices with health and load, the count of unplaced, filters, and only this provider\'s', async () => {
    const g = await group('Mapped');
    const on = await make({ groupId: g.id, latitude: 1.5, longitude: 2.5 });
    const off = await make({ groupId: g.id });
    await t.db.$executeRawUnsafe(`INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime) VALUES ('m1', 'm1', 'u', $1::inet, now(), now())`, on.tunnelIp);
    const map = (await t.call('GET', `/nas/map?groupId=${g.id}`, { token: admin.token })).body;
    expect(map.unplaced).toBe(1);
    expect(map.devices).toHaveLength(1);
    expect(map.devices[0]).toMatchObject({ id: on.id, latitude: 1.5, longitude: 2.5, groupName: 'Mapped', openSessions: 1, isActive: true });
    expect(map.devices[0].health.status).toBeDefined();
    expect(map.devices.map((d: any) => d.id)).not.toContain(off.id);
    expect((await t.call('GET', '/nas/map', { token: otherAdmin.token })).body.devices.map((d: any) => d.id)).not.toContain(on.id);
    expect((await t.call('GET', '/nas/map', { token: reseller.token })).status).toBe(403);
  });
});
