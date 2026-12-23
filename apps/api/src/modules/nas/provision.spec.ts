import { createPrivateKey, createPublicKey } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { newWireguardKeys, nextTunnelIp, routerScript } from './provision.js';

const settings = { hubPublicKey: 'Kz8GrLZz8Xa1qhwUCe60ZK1nvB0VizimHOWl+RJQtkU=', hubEndpoint: '34.18.27.30:51820', hubTunnelIp: '10.200.0.1' };
const device = { shortname: 'Main', tunnelIp: '10.200.1.2', wgPublicKey: 'x', apiUser: null, apiPort: 8729 };

describe('newWireguardKeys', () => {
  it('makes a matching 44-character key pair', () => {
    const { privateKey, publicKey } = newWireguardKeys();
    expect(privateKey).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(publicKey).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    const der = Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), Buffer.from(privateKey, 'base64')]);
    const derived = createPublicKey(createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })).export({ type: 'spki', format: 'der' });
    expect(derived.subarray(derived.length - 32).toString('base64')).toBe(publicKey);
  });
});

describe('nextTunnelIp', () => {
  it('starts at 10.200.1.2 and skips taken addresses', () => {
    expect(nextTunnelIp([])).toBe('10.200.1.2');
    expect(nextTunnelIp(['10.200.1.2', '10.200.1.3'])).toBe('10.200.1.4');
    expect(nextTunnelIp(['10.200.1.2'].concat(Array.from({ length: 253 }, (_, i) => `10.200.1.${i + 3}`)))).toBe('10.200.2.1');
  });
});

describe('routerScript with a generated key', () => {
  it('puts the private key on the interface and no key to look up', () => {
    const { script } = routerScript(device, settings, { radiusSecret: 'sekret', privateKey: 'PRIV' });
    expect(script).toContain('/interface wireguard set [find name=wg-billing] listen-port=51871 private-key="PRIV"');
    expect(script).not.toContain('wireguard print');
  });
});

/** The lines RouterOS would run. */
const commands = (script: string) => script.split('\n').filter((l) => l && !l.startsWith('#'));

describe('routerScript', () => {
  it('routes the hub through the tunnel, and a separate RADIUS address too', () => {
    const route = (ip: string) => `/ip route add dst-address=${ip}/32 gateway=wg-billing comment="billing hub"`;
    expect(commands(routerScript(device, settings).script)).toContain(route('10.200.0.1'));
    const { script } = routerScript(device, { ...settings, radiusTunnelIp: '10.200.0.2' });
    expect(commands(script)).toEqual(expect.arrayContaining([route('10.200.0.1'), route('10.200.0.2')]));
    expect(script).toContain('allowed-address=10.200.0.1/32,10.200.0.2/32');
  });

  it('without the secrets, runs nothing that holds a placeholder or removes a working secret', () => {
    const run = commands(routerScript({ ...device, apiUser: 'billing' }, settings).script);
    expect(run.filter((l) => l.includes('<'))).toEqual([]);
    expect(run.filter((l) => /\/radius (add|remove)|private-key|password=/.test(l))).toEqual([]);
    expect(run).toContain('/radius set [find comment="billing"] address=10.200.0.1 src-address=10.200.1.2');
  });

  it('with the secrets, replaces its own RADIUS entry and sets the API password', () => {
    const run = commands(routerScript({ ...device, apiUser: 'billing' }, settings, { radiusSecret: 'sekret', apiPassword: 'pa$s' }).script);
    expect(run.indexOf('/radius remove [find comment="billing"]')).toBeLessThan(run.findIndex((l) => l.startsWith('/radius add')));
    expect(run.some((l) => l.includes('/user add name="billing" group=billing-read password="pa\\$s"'))).toBe(true);
    expect(run.filter((l) => l.includes('<'))).toEqual([]);
  });

  it('never changes a router user it did not make', () => {
    const d = { shortname: 'r', tunnelIp: '10.200.1.2', wgPublicKey: 'k', apiPort: null };
    const user = (apiUser: string) => commands(routerScript({ ...d, apiUser }, { hubPublicKey: 'h', hubEndpoint: 'hub:51820', hubTunnelIp: '10.200.0.1', radiusServerIp: '10.200.0.1' }, { radiusSecret: 's', privateKey: 'p', apiPassword: 'pw' }).script).filter((l) => l.includes('/user '));
    // Every change of an existing user is limited to the script's own read-only group.
    const sets = user('kartnet-api').join('\n').match(/\/user set \[find [^\]]*\]/g);
    expect(sets).toEqual(['/user set [find name="kartnet-api" group=billing-read]']);
    // A device saved with the router's own administrator, before that was refused.
    for (const name of ['admin', 'Admin']) expect(user(name)).toEqual([]);
  });
  it('adds http-pap to the hotspot logins only where it is missing, keeping the others', () => {
    const line = commands(routerScript(device, settings).script).find((l) => l.includes('login-by'))!;
    expect(line).toContain(':if ([:typeof [:find $have "http-pap"]] = "nil")');
    expect(line).toContain('login-by=($all . "http-pap")');
  });

  it('lets the hub through the firewall for Winbox, the API and disconnects', () => {
    const run = commands(routerScript(device, settings).script).join('\n');
    expect(run).toContain('src-address=10.200.0.1 protocol=tcp dst-port=8291,8729 action=accept');
    expect(run).toContain('src-address=10.200.0.1 protocol=udp dst-port=3799 action=accept');
  });
});
