import { describe, expect, it } from 'vitest';
import { deviceHealth, type HealthInput } from './device-health.js';
import { hubPeers, ros, routerScript } from './provision.js';

const NOW = new Date('2026-11-27T12:00:00Z');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
const input = (o: Partial<HealthInput> = {}, probe: Partial<HealthInput['probe']> = {}): HealthInput => ({
  now: NOW, isActive: true, probe: { at: null, ok: null, cpuLoad: null, ...probe }, lastAccountingAt: null, failedCommands: 0, ...o,
});

describe('deviceHealth', () => {
  it('is online on a fresh good probe, or on recent accounting alone', () => {
    expect(deviceHealth(input({}, { at: ago(1), ok: true, cpuLoad: 10 }))).toEqual({ status: 'online', reason: 'probe_ok' });
    expect(deviceHealth(input({ lastAccountingAt: ago(10) }))).toEqual({ status: 'online', reason: 'accounting_recent' });
  });
  it('is offline only when the latest probe failed and nothing else is arriving', () => {
    expect(deviceHealth(input({}, { at: ago(1), ok: false }))).toEqual({ status: 'offline', reason: 'probe_failed' });
    // A failed probe while accounting still flows is the probe path, not the router.
    expect(deviceHealth(input({ lastAccountingAt: ago(2) }, { at: ago(1), ok: false })).status).toBe('online');
  });
  it('does not call a router offline because the worker stopped probing', () => {
    expect(deviceHealth(input({}, { at: ago(60), ok: true })).status).toBe('unknown');
    expect(deviceHealth(input({}, { at: ago(60), ok: false })).status).toBe('unknown');
    expect(deviceHealth(input({ lastAccountingAt: ago(60) }))).toEqual({ status: 'unknown', reason: 'stale' });
    expect(deviceHealth(input())).toEqual({ status: 'unknown', reason: 'no_data' });
  });
  it('names the cause: no tunnel, or a login the router refuses', () => {
    expect(deviceHealth(input({ tunnel: 'down' }, { at: ago(1), ok: false }))).toEqual({ status: 'offline', reason: 'tunnel_down' });
    expect(deviceHealth(input({ tunnel: 'never' }))).toEqual({ status: 'offline', reason: 'tunnel_never' });
    expect(deviceHealth(input({ tunnel: 'connected' }, { at: ago(1), ok: false, error: 'The router refused the login' }))).toEqual({ status: 'degraded', reason: 'login_refused' });
    expect(deviceHealth(input({ tunnel: 'connected' }, { at: ago(1), ok: false, error: 'No connection' })).reason).toBe('probe_failed');
    expect(deviceHealth(input({ tunnel: 'down', lastAccountingAt: ago(1) })).status).toBe('online');
  });
  it('is degraded when online but overloaded or ignoring disconnects', () => {
    expect(deviceHealth(input({}, { at: ago(1), ok: true, cpuLoad: 95 }))).toEqual({ status: 'degraded', reason: 'high_cpu' });
    expect(deviceHealth(input({ failedCommands: 2 }, { at: ago(1), ok: true, cpuLoad: 5 }))).toEqual({ status: 'degraded', reason: 'commands_failing' });
    expect(deviceHealth(input({ failedCommands: 1, lastAccountingAt: ago(3) })).status).toBe('degraded');
  });
  it('failed commands do not make a dead router degraded: it is offline or unknown', () => {
    expect(deviceHealth(input({ failedCommands: 3 }, { at: ago(1), ok: false })).status).toBe('offline');
  });
  it('is disabled when switched off, whatever else is true', () => {
    expect(deviceHealth(input({ isActive: false, lastAccountingAt: ago(1) })).status).toBe('disabled');
  });
});

describe('provisioning text', () => {
  const device = { shortname: 'Branch "1"', tunnelIp: '10.200.1.2', wgPublicKey: 'A'.repeat(43) + '=', apiUser: 'billing', apiPort: 8729 };
  const settings = { hubPublicKey: 'B'.repeat(43) + '=', hubEndpoint: 'hub.example.com:51820', hubTunnelIp: '10.200.0.1' };

  it('quotes RouterOS strings so a value cannot break out of its command', () => {
    expect(ros('a"b$c\\d?')).toBe('"a\\"b\\$c\\\\d\\?"');
    expect(ros('line\nbreak')).toBe('"line break"');
  });
  it('builds a script from the device and the hub settings, with nothing missing', () => {
    const { script, missing } = routerScript(device, settings, { radiusSecret: 'sh@red-secret' });
    expect(missing).toEqual([]);
    expect(script).toContain('/ip address add address=10.200.1.2/32 interface=wg-billing');
    expect(script).toContain(`public-key="${'B'.repeat(43)}=" endpoint-address=hub.example.com endpoint-port=51820 allowed-address=10.200.0.1/32`);
    expect(script).toContain('/radius add service=hotspot,ppp address=10.200.0.1 secret="sh@red-secret" src-address=10.200.1.2');
    expect(script).toContain('/radius incoming set accept=yes port=3799');
    expect(script).toContain('api-ssl disabled=no port=8729');
    expect(script).toContain('policy=read,api'); // management is read-only
    expect(script).toContain('address=10.200.0.1/32'); // and only the hub may use it
    expect(script).not.toMatch(/\n[^#\n]*Branch "1"/); // the name never reaches a command
  });
  it('shows placeholders, and names the missing settings, rather than inventing values', () => {
    const { script, missing } = routerScript(device, {});
    expect(missing).toEqual(['WG_HUB_PUBLIC_KEY', 'WG_HUB_ENDPOINT', 'WG_HUB_TUNNEL_IP']);
    expect(script).toContain('<RADIUS shared secret>');
    expect(script).toContain('<hub public key>');
  });
  it('leaves out the management section for a device with no API login', () => {
    expect(routerScript({ ...device, apiUser: null }, settings).script).not.toContain('api-ssl');
  });
  it('lists the hub peers, one per router, pinned to its own address', () => {
    const text = hubPeers([{ shortname: 'a', tunnelIp: '10.200.1.2', wgPublicKey: 'K1' }, { shortname: 'b', tunnelIp: '10.200.1.3', wgPublicKey: 'K2' }]);
    expect(text).toContain('PublicKey = K1\nAllowedIPs = 10.200.1.2/32');
    expect(text).toContain('PublicKey = K2\nAllowedIPs = 10.200.1.3/32');
  });
});
