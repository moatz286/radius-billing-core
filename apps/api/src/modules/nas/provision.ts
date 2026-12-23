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

/** What the script may show only while it is being handed over: later scripts leave these out. */
export interface ProvisionSecrets {
  radiusSecret?: string;
  /** The router's own WireGuard key, when the server made it. */
  privateKey?: string;
  apiPassword?: string;
}

/** The read-only login the server makes on a router when the operator gives none. */
export const DEFAULT_API_USER = 'kartnet-api';

/**
 * RouterOS's own administrator. The hub's login is read-only and limited to the hub's address, so putting those limits on this
 * account would lock the owner out of the router.
 */
export const isRouterAdmin = (user: string) => /^admin$/i.test(user.trim());

/** The tunnel's local port on the router. Not RouterOS's default (13231): another tunnel on the router usually has that one. */
const LISTEN_PORT = 51871;

/**
 * Safe to paste more than once, and on a router that already has other tunnels and RADIUS servers: it replaces only what an
 * earlier copy of it made. What needs a secret this copy does not have is written as a comment, so pasting it never removes a
 * working secret or password.
 */
export function routerScript(d: ProvisionDevice, s: ProvisionSettings, secrets: ProvisionSecrets = {}): { script: string; missing: string[] } {
  const { radiusSecret, privateKey, apiPassword } = secrets;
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
  const tunnelHosts = [...new Set([hubIp, radiusIp])];
  const radiusAdd = `/radius add service=hotspot,ppp address=${radiusIp} secret=${radiusSecret ? ros(radiusSecret) : ph('RADIUS shared secret')} src-address=${d.tunnelIp} timeout=3s comment="billing"`;

  // Ahead of the router's own rules, which usually end by dropping everything that is not from the LAN.
  const accept = (match: string) => {
    const add = `/ip firewall filter add chain=input in-interface=wg-billing src-address=${hubIp} ${match} action=accept comment="billing hub"`;
    return `:if ([:len [/ip firewall filter find chain=input dynamic=no]] > 0) do={${add} place-before=[:pick [/ip firewall filter find chain=input dynamic=no] 0]} else={${add}}`;
  };

  const lines = [
    `# ${d.shortname.replace(/[\r\n]/g, ' ')}: tunnel to the billing hub, RADIUS, and management.`,
    '# RouterOS 7. Paste into the router\'s terminal. Pasting it again is safe.',
    '',
    privateKey ? '# 1. The tunnel. This script holds the router\'s private key: it is shown once, so keep it to yourself.' : '# 1. The tunnel. After this, "/interface wireguard print" must show the public key below:',
    ...(privateKey ? [] : [`#    ${d.wgPublicKey}`]),
    ':if ([:len [/interface wireguard find name=wg-billing]] = 0) do={/interface wireguard add name=wg-billing}',
    `/interface wireguard set [find name=wg-billing] listen-port=${LISTEN_PORT}${privateKey ? ` private-key=${ros(privateKey)}` : ''}`,
    '/ip address remove [find interface=wg-billing]',
    `/ip address add address=${d.tunnelIp}/32 interface=wg-billing`,
    '/interface wireguard peers remove [find interface=wg-billing]',
    `/interface wireguard peers add interface=wg-billing public-key=${ros(hubKey)} endpoint-address=${host} endpoint-port=${port} allowed-address=${tunnelHosts.map((h) => `${h}/32`).join(',')} persistent-keepalive=25s comment="billing hub"`,
    '# RouterOS makes no route from allowed-address. Without this one, nothing the router sends to the hub enters the tunnel.',
    '/ip route remove [find comment="billing hub"]',
    ...tunnelHosts.map((h) => `/ip route add dst-address=${h}/32 gateway=wg-billing comment="billing hub"`),
    '',
    '# 2. RADIUS: authentication, accounting, and accepting disconnects and speed changes.',
    ...(radiusSecret
      ? ['/radius remove [find comment="billing"]', radiusAdd]
      : [
          `/radius set [find comment="billing"] address=${radiusIp} src-address=${d.tunnelIp}`,
          '# If "/radius print" shows no entry named billing, make a new secret on the devices page and paste the script it gives:',
          `# ${radiusAdd}`,
        ]),
    '/radius incoming set accept=yes port=3799',
    '/ip hotspot profile set [find] use-radius=yes radius-accounting=yes radius-interim-update=received',
    '# Our login page sends the password as http-pap. It is added to the ways each profile already allows.',
    ':foreach p in=[/ip hotspot profile find] do={:local have [:toarray [/ip hotspot profile get $p login-by]]; :if ([:typeof [:find $have "http-pap"]] = "nil") do={:local all ""; :foreach m in=$have do={:set all ($all . $m . ",")}; /ip hotspot profile set $p login-by=($all . "http-pap")}}',
    '# PPPoE subscribers: a local /ppp secret still wins; anyone else is checked by RADIUS.',
    '/ppp aaa set use-radius=yes accounting=yes interim-update=5m',
    '# RouterOS asks the first RADIUS server and tries the next only when it gets no answer, never after a rejection.',
    `:if ([:len [/radius find where disabled=no address!=${radiusIp}]] > 0) do={:put "WARNING: this router has other RADIUS servers. While one above billing answers, billing cards are rejected. See /radius print"}`,
    '',
    '# 3. The hub may reach the router: disconnects, the API, Winbox (only while remote access is switched on), and ping.',
    '/ip firewall filter remove [find comment="billing hub"]',
    accept('protocol=icmp'),
    accept(`protocol=tcp dst-port=8291,${d.apiPort}`),
    accept('protocol=udp dst-port=3799'),
  ];
  if (d.apiUser && isRouterAdmin(d.apiUser)) {
    lines.push('', `# 4. No API login is set up: "${d.apiUser.replace(/[\r\n]/g, ' ')}" is the router's own administrator. Give the device another user name on the devices page.`);
  } else if (d.apiUser) {
    const user = ros(d.apiUser);
    const login = `group=billing-read password=${apiPassword ? ros(apiPassword) : ph('the API password you stored')} address=${hubIp}/32`;
    const saveUser = `:if ([:len [/user find name=${user}]] = 0) do={/user add name=${user} ${login}} else={:if ([:len [/user find name=${user} group=billing-read]] > 0) do={/user set [find name=${user} group=billing-read] ${login}} else={:put "WARNING: the router already has a user with this name that this script did not make. It was not changed: choose another API user name"}}`;
    lines.push(
      '',
      '# 4. A read-only login for the billing hub: it may look at the router, nothing else.',
      ':if ([:len [/certificate find name=billing-api]] = 0) do={/certificate add name=billing-api common-name=billing-api days-valid=3650; /certificate sign billing-api}',
      `/ip service set api-ssl disabled=no port=${d.apiPort} certificate=billing-api address=${hubIp}/32`,
      ':if ([:len [/user group find name=billing-read]] = 0) do={/user group add name=billing-read policy=read,api}',
      ...(apiPassword ? [saveUser] : ['# If the router has no such login yet, put the password in this line and paste it without the #:', `# ${saveUser}`]),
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
