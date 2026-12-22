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
    const { script } = routerScript(device, settings, 'sekret', 'PRIV');
    expect(script).toContain('/interface wireguard add name=wg-billing listen-port=13231 private-key="PRIV"');
    expect(script).not.toContain('wireguard print');
  });
});
