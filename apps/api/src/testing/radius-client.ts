import { createHash, randomBytes } from 'node:crypto';
import dgram from 'node:dgram';

/** The few RADIUS attributes the tests need (RFC 2865 / 2866). */
const A = {
  userName: 1, userPassword: 2, nasIp: 4, framedIp: 8, replyMessage: 18, vendor: 26, sessionTimeout: 27,
  calledStation: 30, callingStation: 31, nasIdentifier: 32, acctStatusType: 40, acctInputOctets: 42,
  acctOutputOctets: 43, acctSessionId: 44, acctSessionTime: 46, acctInputGigawords: 52, acctOutputGigawords: 53,
  acctTerminateCause: 49, acctInterim: 85,
} as const;
const MIKROTIK = 14988;
const MIKROTIK_RATE_LIMIT = 8;

type Attr = [number, Buffer];
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
const md5 = (...parts: Buffer[]) => createHash('md5').update(Buffer.concat(parts)).digest();

function encode(code: number, id: number, authenticator: Buffer, attrs: Attr[]): Buffer {
  const body = Buffer.concat(attrs.map(([t, v]) => Buffer.concat([Buffer.from([t, v.length + 2]), v])));
  const head = Buffer.alloc(4);
  head[0] = code;
  head[1] = id;
  head.writeUInt16BE(20 + body.length, 2);
  return Buffer.concat([head, authenticator, body]);
}

/** PAP: the password is padded to 16 bytes and XORed with a chain of MD5 hashes (RFC 2865 5.2). */
function hidePassword(password: string, secret: Buffer, requestAuth: Buffer): Buffer {
  const raw = Buffer.from(password);
  const padded = Buffer.concat([raw, Buffer.alloc((16 - (raw.length % 16)) % 16 || (raw.length === 0 ? 16 : 0))]);
  const out: Buffer[] = [];
  let prev = requestAuth;
  for (let i = 0; i < padded.length; i += 16) {
    const key = md5(secret, prev);
    const block = Buffer.from(padded.subarray(i, i + 16).map((b, j) => b ^ key[j]));
    out.push(block);
    prev = block;
  }
  return Buffer.concat(out);
}

export interface RadiusReply {
  accepted: boolean;
  code: number;
  attrs: Map<number, Buffer[]>;
  vendor: { vendor: number; type: number; value: Buffer }[];
  replyMessage?: string;
  sessionTimeout?: number;
  interimInterval?: number;
  /** Mikrotik-Rate-Limit, "rx/tx" as the router reads it. */
  rateLimit?: string;
}

function parse(packet: Buffer, requestAuth: Buffer, secret: Buffer, id: number): RadiusReply {
  if (packet[1] !== id) throw new Error('RADIUS reply for a different request');
  // The reply must be signed with our secret, or anyone on the network could answer.
  const expected = md5(packet.subarray(0, 4), requestAuth, packet.subarray(20), secret);
  if (!expected.equals(packet.subarray(4, 20))) throw new Error('RADIUS reply failed its authenticator check');
  const attrs = new Map<number, Buffer[]>();
  const vendor: RadiusReply['vendor'] = [];
  for (let i = 20; i < packet.length; ) {
    const t = packet[i];
    const l = packet[i + 1];
    const v = packet.subarray(i + 2, i + l);
    attrs.set(t, [...(attrs.get(t) ?? []), v]);
    if (t === A.vendor && v.length >= 6) {
      for (let j = 4; j < v.length; ) {
        vendor.push({ vendor: v.readUInt32BE(0), type: v[j], value: v.subarray(j + 2, j + v[j + 1]) });
        j += v[j + 1];
      }
    }
    i += l;
  }
  const first = (t: number) => attrs.get(t)?.[0];
  return {
    accepted: packet[0] === 2 || packet[0] === 5,
    code: packet[0],
    attrs,
    vendor,
    replyMessage: first(A.replyMessage)?.toString(),
    sessionTimeout: first(A.sessionTimeout)?.readUInt32BE(0),
    interimInterval: first(A.acctInterim)?.readUInt32BE(0),
    rateLimit: vendor.find((x) => x.vendor === MIKROTIK && x.type === MIKROTIK_RATE_LIMIT)?.value.toString(),
  };
}

export interface AccountingFields {
  username: string;
  sessionId: string;
  /** 'start' | 'interim' | 'stop' */
  type: 'start' | 'interim' | 'stop';
  seconds?: number;
  inputOctets?: number;
  outputOctets?: number;
  framedIp?: string;
  terminateCause?: number;
  /** Times 2^32 octets, added to both directions (what a NAS sends past 4 GiB). */
  gigawords?: number;
}

/** A minimal RADIUS client for tests: PAP login and accounting, over UDP, with replies verified. */
export class RadiusClient {
  constructor(
    private readonly host: string,
    private readonly secret: string,
    private readonly nasIp = '10.200.1.2',
    private readonly ports = { auth: 1812, acct: 1813 },
  ) {}

  private send(port: number, packet: Buffer, requestAuth: Buffer, id: number, timeoutMs = 8000): Promise<RadiusReply> {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket('udp4');
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error(`No RADIUS reply from ${this.host}:${port} within ${timeoutMs} ms`));
      }, timeoutMs);
      socket.once('message', (msg) => {
        clearTimeout(timer);
        socket.close();
        try {
          resolve(parse(msg, requestAuth, Buffer.from(this.secret), id));
        } catch (e) {
          reject(e);
        }
      });
      socket.send(packet, port, this.host, (err) => {
        if (err) {
          clearTimeout(timer);
          socket.close();
          reject(err);
        }
      });
    });
  }

  login(o: { username: string; password: string; mac?: string }): Promise<RadiusReply> {
    const id = randomBytes(1)[0];
    const auth = randomBytes(16);
    const attrs: Attr[] = [
      [A.userName, Buffer.from(o.username)],
      [A.userPassword, hidePassword(o.password, Buffer.from(this.secret), auth)],
      [A.nasIp, Buffer.from(this.nasIp.split('.').map(Number))],
      [A.nasIdentifier, Buffer.from('test-nas')],
      [A.calledStation, Buffer.from('AA-BB-CC-00-00-01')],
      [A.callingStation, Buffer.from(o.mac ?? 'DE-AD-BE-EF-00-01')],
    ];
    return this.send(this.ports.auth, encode(1, id, auth, attrs), auth, id);
  }

  account(o: AccountingFields): Promise<RadiusReply> {
    const id = randomBytes(1)[0];
    const status = { start: 1, stop: 2, interim: 3 }[o.type];
    const attrs: Attr[] = [
      [A.acctStatusType, u32(status)],
      [A.acctSessionId, Buffer.from(o.sessionId)],
      [A.userName, Buffer.from(o.username)],
      [A.nasIp, Buffer.from(this.nasIp.split('.').map(Number))],
      [A.calledStation, Buffer.from('AA-BB-CC-00-00-01')],
      [A.callingStation, Buffer.from('DE-AD-BE-EF-00-01')],
    ];
    if (o.framedIp) attrs.push([A.framedIp, Buffer.from(o.framedIp.split('.').map(Number))]);
    if (o.seconds !== undefined) attrs.push([A.acctSessionTime, u32(o.seconds)]);
    if (o.inputOctets !== undefined) attrs.push([A.acctInputOctets, u32(o.inputOctets)]);
    if (o.outputOctets !== undefined) attrs.push([A.acctOutputOctets, u32(o.outputOctets)]);
    if (o.gigawords) {
      attrs.push([A.acctInputGigawords, u32(o.gigawords)], [A.acctOutputGigawords, u32(o.gigawords)]);
    }
    if (o.terminateCause !== undefined) attrs.push([A.acctTerminateCause, u32(o.terminateCause)]);
    // An accounting request is signed over a zeroed authenticator (RFC 2866 3).
    const zero = Buffer.alloc(16);
    const unsigned = encode(4, id, zero, attrs);
    const requestAuth = md5(unsigned, Buffer.from(this.secret));
    const packet = Buffer.concat([unsigned.subarray(0, 4), requestAuth, unsigned.subarray(20)]);
    return this.send(this.ports.acct, packet, requestAuth, id);
  }
}
