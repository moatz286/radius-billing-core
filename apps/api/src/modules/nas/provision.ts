import { generateKeyPairSync } from 'node:crypto';
/**
 * What an operator pastes to bring a router and the hub together. Pure text: nothing here talks to a
 * device. Values the server does not know (the hub's key, the RADIUS server's address) come from its
 * settings; when one is missing the output shows a <placeholder> to fill in, never an invented value.
 */
export interface ProvisionSettings {
  hubPublicKey?: string;
  /** host:port the routers dial. */
  hubEndpoint?: string;
  /** The hub's address inside the tunnel. */
  hubTunnelIp?: string;
  /** Where FreeRADIUS listens inside the tunnel; defaults to the hub. */
  radiusTunnelIp?: string;
}

export interface ProvisionDevice {
  shortname: string;
  tunnelIp: string;
  wgPublicKey: string;
  apiUser: string | null;
  apiPort: number;
}

/** A RouterOS string literal: quoted, with the characters the script language treats specially escaped. */
export function ros(value: string): string {
  // Control characters (including newlines) would end the command; they are replaced on purpose.
  // oxlint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, ' ');
  return `"${clean.replace(/[\\"$?]/g, (c) => `\\${c}`)}"`;
}

const ph = (name: string) => `<${name}>`;

export function routerScript(d: ProvisionDevice, s: ProvisionSettings, radiusSecret: string | null, privateKey?: string): { script: string; missing: string[] } {
  const missing: string[] = [];
  const need = (v: string | undefined, name: string, setting: string) => {
    if (v) return v;
    missing.push(setting);
    return ph(name);
  };
  const hubKey = need(s.hubPublicKey, 'hub public key', 'WG_HUB_PUBLIC_KEY');
  const endpoint = need(s.hubEndpoint, 'hub host:port', 'WG_HUB_ENDPOINT');
  const hubIp = need(s.hubTunnelIp, 'hub tunnel ip', 'WG_HUB_TUNNEL_IP');
  const radiusIp = s.radiusTunnelIp ?? hubIp;
  const [host, port = '13231'] = endpoint.includes(':') && !endpoint.startsWith('<') ? endpoint.split(/:(?=[^:]*$)/) : [endpoint];

  const lines = [
    `# ${d.shortname.replace(/[\r\n]/g, ' ')}: tunnel to the billing hub, RADIUS, and read-only management.`,
    '# RouterOS 7. Paste into the router\'s terminal.',
    '',
    privateKey ? '# 1. The tunnel. This script holds the router\'s private key: it is shown once, so keep it to yourself.' : '# 1. The tunnel. After this, "/interface wireguard print" must show the public key below:',
    ...(privateKey ? [] : [`#    ${d.wgPublicKey}`]),
    `/interface wireguard add name=wg-billing listen-port=13231${privateKey ? ` private-key=${ros(privateKey)}` : ''}`,
    `/ip address add address=${d.tunnelIp}/32 interface=wg-billing`,
    `/interface wireguard peers add interface=wg-billing public-key=${ros(hubKey)} endpoint-address=${host} endpoint-port=${port} allowed-address=${hubIp}/32 persistent-keepalive=25s comment="billing hub"`,
    '',
    '# 2. RADIUS: authentication, accounting, and accepting disconnects and speed changes.',
    `/radius add service=hotspot,ppp address=${radiusIp} secret=${radiusSecret ? ros(radiusSecret) : ph('RADIUS shared secret')} src-address=${d.tunnelIp} timeout=3s comment="billing"`,
    '/radius incoming set accept=yes port=3799',
    '/ip hotspot profile set [find] use-radius=yes radius-accounting=yes radius-interim-update=received',
    '# PPPoE subscribers: a local /ppp secret still wins; anyone else is checked by RADIUS.',
    '/ppp aaa set use-radius=yes accounting=yes interim-update=5m',
  ];
  if (d.apiUser) {
    lines.push(
      '',
      '# 3. Read-only management for the billing hub: it may look at the router, nothing else.',
      '/certificate add name=billing-api common-name=billing-api days-valid=3650',
      '/certificate sign billing-api',
      `/ip service set api-ssl disabled=no port=${d.apiPort} certificate=billing-api address=${hubIp}/32`,
      '/user group add name=billing-read policy=read,api',
      `/user add name=${ros(d.apiUser)} group=billing-read password=${ph('the API password you stored')} address=${hubIp}/32`,
    );
  }
  return { script: lines.join('\n') + '\n', missing };
}

/** The hub's WireGuard peers for these devices: append to the hub's interface config. */
export function hubPeers(devices: { shortname: string; tunnelIp: string; wgPublicKey: string }[]): string {
  const blocks = devices.map((d) => `# ${d.shortname.replace(/[\r\n]/g, ' ')}\n[Peer]\nPublicKey = ${d.wgPublicKey}\nAllowedIPs = ${d.tunnelIp}/32\n`);
  return `# ${devices.length} router(s). Apply with: wg syncconf <interface> <(wg-quick strip <interface>)\n\n${blocks.join('\n')}`;
}

/** A WireGuard key pair (Curve25519), both halves as the 44-character base64 the tools use. */
export function newWireguardKeys(): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  const raw = (der: Buffer) => der.subarray(der.length - 32).toString('base64');
  return { privateKey: raw(privateKey.export({ type: 'pkcs8', format: 'der' })), publicKey: raw(publicKey.export({ type: 'spki', format: 'der' })) };
}

/** The first free address in 10.200.1.2 - 10.200.254.254 (10.200.0.x is the hub's). */
export function nextTunnelIp(taken: Iterable<string>): string | null {
  const used = new Set(taken);
  for (let c = 1; c <= 254; c++) for (let d = c === 1 ? 2 : 1; d <= 254; d++) { const ip = `10.200.${c}.${d}`; if (!used.has(ip)) return ip; }
  return null;
}
