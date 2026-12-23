import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_DB_URL, startTestApp, type TestApp } from '../testing/test-app.js';

const WG = (n: number) => `${String(n).padStart(43, 'A')}=`;
let n = 0;
const body = (o: Record<string, unknown> = {}) => ({ shortname: `Router ${++n}`, tunnelIp: `10.200.7.${n + 1}`, wgPublicKey: WG(100 + n), ...o });

describe.skipIf(!TEST_DB_URL)('device health and provisioning', () => {
  let t: TestApp;
  let tenantA: { id: string };
  let tenantB: { id: string };
  let adminA: { token: string };
  let adminB: { token: string };
  let root: { token: string };

  beforeAll(async () => {
    process.env.WG_HUB_PUBLIC_KEY = `${'H'.repeat(43)}=`;
    process.env.WG_HUB_ENDPOINT = 'hub.example.com:51820';
    process.env.WG_HUB_TUNNEL_IP = '10.200.0.1';
    t = await startTestApp('radius_api_devices_test');
    tenantA = await t.tenant('dev-a');
    tenantB = await t.tenant('dev-b');
    adminA = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantA.id });
    adminB = await t.user({ role: 'TENANT_ADMIN', tenantId: tenantB.id });
    root = await t.user({ role: 'SUPER_ADMIN' });
  }, 180_000);
  afterAll(() => {
    delete process.env.WG_HUB_PUBLIC_KEY;
    delete process.env.WG_HUB_ENDPOINT;
    delete process.env.WG_HUB_TUNNEL_IP;
    return t?.close();
  });

  const make = async (o: Record<string, unknown> = {}) => (await t.call('POST', '/nas', { token: adminA.token, body: body(o) })).body;
  const health = async (id: number) => (await t.call('GET', `/nas/${id}`, { token: adminA.token })).body;
  const accounting = (ip: string, minutesAgo: number, stopped = false) =>
    t.db.$executeRawUnsafe(
      `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime, acctstoptime) VALUES ($1, $1, 'u', $2::inet, now() - interval '${minutesAgo} minutes', now() - interval '${minutesAgo} minutes', ${stopped ? "now()" : 'NULL'})`,
      `s-${Math.random()}`, ip,
    );

  describe('health', () => {
    it('with only a name, makes the key and address and puts the private key in the script once', async () => {
      const r = await t.call('POST', '/nas', { token: adminA.token, body: { shortname: 'Easy' } });
      expect(r.status).toBe(201);
      expect(r.body.tunnelIp).toMatch(/^10\.200\.\d+\.\d+$/);
      expect(r.body.wgPublicKey).toMatch(/^[A-Za-z0-9+/]{43}=$/);
      expect(r.body.routerosScript).toMatch(/\/interface wireguard set \[find name=wg-billing\] listen-port=51871 private-key="[A-Za-z0-9+/]{43}="/);
      const again = await t.call('GET', `/nas/${r.body.id}/provision`, { token: adminA.token });
      expect(JSON.stringify(again.body)).not.toContain('private-key');
    });

    it('is unknown for a router nothing has been heard from', async () => {
      const d = await make();
      expect((await health(d.id)).health).toEqual({ status: 'unknown', reason: 'no_data' });
    });
    it('is online from recent accounting, and counts the open sessions', async () => {
      const d = await make();
      await accounting(d.tunnelIp, 2);
      await accounting(d.tunnelIp, 3);
      await accounting(d.tunnelIp, 4, true);
      const h = await health(d.id);
      expect(h.health).toEqual({ status: 'online', reason: 'accounting_recent' });
      expect(h.openSessions).toBe(2);
      expect(h.lastAccountingAt).not.toBeNull();
    });
    it("does not count another router's accounting", async () => {
      const a = await make();
      const b = await make();
      await accounting(b.tunnelIp, 1);
      expect((await health(a.id)).health.status).toBe('unknown');
    });
    it('follows what the net-worker last found by probing', async () => {
      const d = await make({ apiUser: 'billing', apiPassword: 'pw' });
      await t.db.nasDevice.update({ where: { id: d.id }, data: { lastProbeAt: new Date(), probeOk: true, rosVersion: '7.15', boardName: 'hAP', uptimeSeconds: 5, cpuLoad: 12 } });
      let h = await health(d.id);
      expect(h.health).toEqual({ status: 'online', reason: 'probe_ok' });
      expect(h.probe).toMatchObject({ ok: true, version: '7.15', board: 'hAP', uptimeSeconds: 5, cpuLoad: 12 });
      await t.db.nasDevice.update({ where: { id: d.id }, data: { cpuLoad: 97 } });
      expect((await health(d.id)).health).toEqual({ status: 'degraded', reason: 'high_cpu' });
      await t.db.nasDevice.update({ where: { id: d.id }, data: { probeOk: false, probeError: 'No answer within 5000 ms', cpuLoad: null } });
      h = await health(d.id);
      expect(h.health).toEqual({ status: 'offline', reason: 'probe_failed' });
      expect(h.probe.error).toBe('No answer within 5000 ms');
    });
    it('is degraded when disconnects to it keep failing', async () => {
      const d = await make();
      await accounting(d.tunnelIp, 1);
      await t.db.sessionCommand.create({ data: { tenantId: tenantA.id, kind: 'DISCONNECT', status: 'FAILED', username: 'u', acctSessionId: 'x', nasIp: d.tunnelIp, reason: 'admin', requestedBy: 'test', attempts: 5 } });
      expect((await health(d.id)).health).toEqual({ status: 'degraded', reason: 'commands_failing' });
    });
    it('is disabled when switched off, and the list carries health for every device', async () => {
      const d = await make();
      await t.call('PATCH', `/nas/${d.id}`, { token: adminA.token, body: { isActive: false } });
      const list = (await t.call('GET', '/nas', { token: adminA.token })).body;
      expect(list.find((x: any) => x.id === d.id).health.status).toBe('disabled');
      expect(list.every((x: any) => x.health && 'openSessions' in x)).toBe(true);
    });
    it('filters by status and search, and counts each state', async () => {
      const tag = `Filt${++n}`;
      const on = await make({ shortname: `${tag} on` });
      const off = await make({ shortname: `${tag} off` });
      await accounting(on.tunnelIp, 1);
      await t.call('PATCH', `/nas/${off.id}`, { token: adminA.token, body: { isActive: false } });
      const get = async (qs: string) => (await t.call('GET', `/nas?${qs}`, { token: adminA.token })).body;
      expect((await get(`q=${tag.toLowerCase()}`)).map((d: any) => d.id).sort((a: number, b: number) => a - b)).toEqual([on.id, off.id].sort((a, b) => a - b));
      expect((await get(`q=${tag}&status=online`)).map((d: any) => d.id)).toEqual([on.id]);
      expect((await get(`q=${tag}&status=disabled`)).map((d: any) => d.id)).toEqual([off.id]);
      expect((await t.call('GET', '/nas?status=bogus', { token: adminA.token })).status).toBe(400);
      const sum = (await t.call('GET', '/nas/summary', { token: adminA.token })).body;
      expect(sum.total).toBe(sum.online + sum.degraded + sum.offline + sum.unknown + sum.disabled);
      expect(sum.online).toBeGreaterThanOrEqual(1);
      expect(sum.openSessions).toBeGreaterThanOrEqual(1);
      expect((await t.call('GET', '/nas/summary', { token: adminB.token })).body).toMatchObject({ total: 0, openSessions: 0 });
    });
    it('shows last seen from accounting when no probe has succeeded', async () => {
      const d = await make();
      expect((await health(d.id)).lastSeenAt).toBeNull();
      await accounting(d.tunnelIp, 3, true);
      expect((await health(d.id)).lastSeenAt).not.toBeNull();
    });
    it('deletes a device, but not one with open sessions, nor another tenant\'s', async () => {
      const busy = await make();
      await accounting(busy.tunnelIp, 1);
      const refused = await t.call('DELETE', `/nas/${busy.id}`, { token: adminA.token });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: 'DEVICE_HAS_OPEN_SESSIONS', openSessions: 1 });
      const idle = await make();
      expect((await t.call('DELETE', `/nas/${idle.id}`, { token: adminB.token })).status).toBe(404);
      expect((await t.call('DELETE', `/nas/${idle.id}`, { token: adminA.token })).body).toEqual({ deleted: true });
      expect((await t.call('GET', `/nas/${idle.id}`, { token: adminA.token })).status).toBe(404);
      expect(await t.db.auditLog.count({ where: { action: 'nas.delete', entityId: String(idle.id) } })).toBe(1);
    });
    it("never shows another tenant's router, nor secrets", async () => {
      const d = await make({ apiUser: 'billing', apiPassword: 'router-pass' });
      expect((await t.call('GET', `/nas/${d.id}`, { token: adminB.token })).status).toBe(404);
      expect((await t.call('GET', `/nas/${d.id}/provision`, { token: adminB.token })).status).toBe(404);
      expect((await t.call('GET', '/nas', { token: adminB.token })).body).toEqual([]);
      expect(JSON.stringify(await health(d.id))).not.toMatch(/router-pass|"secret"|apiPassEnc/);
    });
  });

  describe('response shapes (what the frontend can rely on)', () => {
    const SECRET_FIELDS = ['radiusSecret', 'routerosScript', 'missingSettings', 'note'];
    const shape = (o: Record<string, unknown>) => Object.keys(o).filter((k) => !SECRET_FIELDS.includes(k)).sort();

    it('returns the same device fields from create, get, update and the list, with health in each', async () => {
      const created = await make({ apiUser: 'billing', apiPassword: 'pw' });
      const got = (await t.call('GET', `/nas/${created.id}`, { token: adminA.token })).body;
      const patched = (await t.call('PATCH', `/nas/${created.id}`, { token: adminA.token, body: { shortname: 'Renamed', apiPort: 8730 } })).body;
      const listed = (await t.call('GET', '/nas', { token: adminA.token })).body.find((d: any) => d.id === created.id);
      expect(shape(created)).toEqual(shape(got));
      expect(shape(patched)).toEqual(shape(got));
      expect(shape(listed)).toEqual(shape(got));
      expect(patched).toMatchObject({ shortname: 'Renamed', apiPort: 8730, hasApiPassword: true, health: { status: 'unknown' } });
      expect(created.health).toEqual({ status: 'unknown', reason: 'no_data' });
    });

    it('shows the RADIUS secret only when a device is made or its secret rotated, never again', async () => {
      const d = await make();
      expect(d.radiusSecret).toBeTruthy();
      const patched = (await t.call('PATCH', `/nas/${d.id}`, { token: adminA.token, body: { description: 'x' } })).body;
      const got = (await t.call('GET', `/nas/${d.id}`, { token: adminA.token })).body;
      const listed = (await t.call('GET', '/nas', { token: adminA.token })).body.find((x: any) => x.id === d.id);
      for (const body of [patched, got, listed]) expect(JSON.stringify(body)).not.toContain(d.radiusSecret);
      const rotated = (await t.call('POST', `/nas/${d.id}/rotate-secret`, { token: adminA.token })).body;
      expect(Object.keys(rotated).sort()).toEqual(['id', 'missingSettings', 'radiusSecret', 'routerosScript']);
      expect(rotated.radiusSecret).not.toBe(d.radiusSecret);
    });

    it('does not let the tunnel address change: that is a different device', async () => {
      const d = await make();
      expect((await t.call('PATCH', `/nas/${d.id}`, { token: adminA.token, body: { tunnelIp: '10.9.9.9' } })).status).toBe(400);
    });
  });

  describe('provisioning', () => {
    it('gives the set-up script, with the RADIUS secret, when a router is added', async () => {
      const d = await make({ apiUser: 'billing', apiPassword: 'pw' });
      expect(d.radiusSecret).toMatch(/^[A-Za-z0-9_-]{24}$/);
      expect(d.missingSettings).toEqual([]);
      expect(d.routerosScript).toContain(`/radius add service=hotspot,ppp address=10.200.0.1 secret="${d.radiusSecret}" src-address=${d.tunnelIp}`);
      expect(d.routerosScript).toContain(`endpoint-address=hub.example.com endpoint-port=51820`);
      expect(d.routerosScript).toContain('policy=read,api');
    });
    it('shows the script later without the secret, and a new one after rotating', async () => {
      const d = await make();
      await t.db.nasDevice.update({ where: { id: d.id }, data: { apiUser: null, apiPassEnc: null } }); // added before the server made logins
      const later = (await t.call('GET', `/nas/${d.id}/provision`, { token: adminA.token })).body;
      expect(later.routerosScript).toContain('<RADIUS shared secret>');
      expect(later.routerosScript).not.toContain(d.radiusSecret);
      expect(later.routerosScript).not.toContain('api-ssl'); // no API login set up
      const rotated = (await t.call('POST', `/nas/${d.id}/rotate-secret`, { token: adminA.token })).body;
      expect(rotated.routerosScript).toContain(`secret="${rotated.radiusSecret}"`);
      expect(rotated.radiusSecret).not.toBe(d.radiusSecret);
      expect(rotated.routerosScript).toContain('/user add name="kartnet-api"'); // and repairs the missing API login
    });
    it('makes its own API login when none is given, and never takes the router\'s admin', async () => {
      const d = await make();
      expect(d.routerosScript).toMatch(/\/user add name="kartnet-api" group=billing-read password="[A-Za-z0-9_-]{24}"/);
      expect((await t.call('GET', `/nas/${d.id}`, { token: adminA.token })).body).toMatchObject({ apiUser: 'kartnet-api', hasApiPassword: true });
      expect((await t.call('POST', '/nas', { token: adminA.token, body: body({ apiUser: 'Admin', apiPassword: 'pw' }) })).status).toBe(400);
      expect((await t.call('PATCH', `/nas/${d.id}`, { token: adminA.token, body: { apiUser: 'admin' } })).status).toBe(400);
      // Saved before this was refused: a new secret moves it to a login of its own.
      await t.db.nasDevice.update({ where: { id: d.id }, data: { apiUser: 'admin' } });
      const fixed = (await t.call('POST', `/nas/${d.id}/rotate-secret`, { token: adminA.token })).body;
      expect(fixed.routerosScript).not.toContain('name="admin"');
      expect(fixed.routerosScript).toContain('/user add name="kartnet-api"');
      // A login the operator chose keeps its password.
      const own = await make({ apiUser: 'billing', apiPassword: 'pw' });
      expect((await t.call('POST', `/nas/${own.id}/rotate-secret`, { token: adminA.token })).body.routerosScript).not.toContain('kartnet-api');
    });
    it('adds many routers at once, each with its own address', async () => {
      const made = await Promise.all(Array.from({ length: 8 }, (_, i) => t.call('POST', '/nas', { token: adminA.token, body: { shortname: `Bulk ${i}` } })));
      expect(made.map((r) => r.status)).toEqual(Array(8).fill(201));
      expect(new Set(made.map((r) => r.body.tunnelIp)).size).toBe(8);
    });
    it('names the server settings that are not set instead of inventing them', async () => {
      const saved = process.env.WG_HUB_ENDPOINT;
      delete process.env.WG_HUB_ENDPOINT;
      const d = await make();
      process.env.WG_HUB_ENDPOINT = saved;
      expect(d.missingSettings).toEqual(['WG_HUB_ENDPOINT']);
      expect(d.routerosScript).toContain('<hub host:port>');
    });
    it("lists the hub's WireGuard peers for the platform operator only", async () => {
      const d = await make();
      const res = await t.call('GET', '/nas/wireguard/hub-peers', { token: root.token });
      expect(res.status).toBe(200);
      expect(String(res.body)).toContain(`PublicKey = ${d.wgPublicKey}\nAllowedIPs = ${d.tunnelIp}/32`);
      expect((await t.call('GET', '/nas/wireguard/hub-peers', { token: adminA.token })).status).toBe(403);
      expect((await t.call('GET', '/nas/wireguard/hub-peers')).status).toBe(401);
    });
    it('can be narrowed to one provider', async () => {
      const d = await make();
      const only = await t.call('GET', `/nas/wireguard/hub-peers?tenantId=${tenantB.id}`, { token: root.token });
      expect(only.status).toBe(200);
      expect(String(only.body)).not.toContain(d.wgPublicKey);
      expect((await t.call('GET', `/nas/wireguard/hub-peers?tenantId=${tenantA.id}`, { token: root.token })).status).toBe(200);
    });
    it('leaves a switched-off router out of the hub peers', async () => {
      const d = await make();
      await t.call('PATCH', `/nas/${d.id}`, { token: adminA.token, body: { isActive: false } });
      expect(String((await t.call('GET', '/nas/wireguard/hub-peers', { token: root.token })).body)).not.toContain(d.wgPublicKey);
    });
  });
});
