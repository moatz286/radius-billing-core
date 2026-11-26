import { createHash, randomBytes } from 'node:crypto';

/**
 * RADIUS packets (RFC 2865, 2866, 5176): just enough to log a user in, account for a session, and
 * tell a router to disconnect one or change its limits. One implementation, used by the net-worker
 * to talk to routers and by the tests to talk to FreeRADIUS, so the tests exercise the real codec.
 */

export const CODE = {
  accessRequest: 1,
  accessAccept: 2,
  accessReject: 3,
  accountingRequest: 4,
  accountingResponse: 5,
  disconnectRequest: 40,
  disconnectAck: 41,
  disconnectNak: 42,
  coaRequest: 43,
  coaAck: 44,
  coaNak: 45,
} as const;

export const ATTR_TYPE = {
  userName: 1,
  userPassword: 2,
  nasIp: 4,
  framedIp: 8,
  replyMessage: 18,
  vendorSpecific: 26,
  sessionTimeout: 27,
  calledStation: 30,
  callingStation: 31,
  nasIdentifier: 32,
  acctStatusType: 40,
  acctInputOctets: 42,
  acctOutputOctets: 43,
  acctSessionId: 44,
  acctSessionTime: 46,
  acctTerminateCause: 49,
  acctInputGigawords: 52,
  acctOutputGigawords: 53,
  acctInterim: 85,
  errorCause: 101,
} as const;

export const MIKROTIK_VENDOR = 14988;
export const MIKROTIK_RATE_LIMIT = 8;

/** Error-Cause values a router answers a Disconnect or CoA with (RFC 5176 3.5). */
export const ERROR_CAUSE = { sessionContextNotFound: 503, unsupportedAttribute: 401, missingAttribute: 402, administrativelyProhibited: 501 } as const;

export type Attr = [type: number, value: Buffer];

export const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};
export const ipv4 = (ip: string): Buffer => Buffer.from(ip.split('.').map(Number));
const md5 = (...parts: Buffer[]) => createHash('md5').update(Buffer.concat(parts)).digest();

/** A vendor-specific attribute with one sub-attribute (the form RouterOS uses). */
export function vendorAttr(vendor: number, type: number, value: Buffer): Attr {
  return [ATTR_TYPE.vendorSpecific, Buffer.concat([u32(vendor), Buffer.from([type, value.length + 2]), value])];
}

export function encodePacket(code: number, id: number, authenticator: Buffer, attrs: Attr[]): Buffer {
  const body = Buffer.concat(attrs.map(([t, v]) => {
    if (v.length > 253) throw new RangeError(`RADIUS attribute ${t} is too long`);
    return Buffer.concat([Buffer.from([t, v.length + 2]), v]);
  }));
  const head = Buffer.alloc(4);
  head[0] = code;
  head[1] = id;
  head.writeUInt16BE(20 + body.length, 2);
  return Buffer.concat([head, authenticator, body]);
}

/**
 * Accounting, Disconnect and CoA requests are signed over a zeroed authenticator field:
 * MD5(code, id, length, 16 zero octets, attributes, secret) (RFC 2866 3, RFC 5176 2.3).
 * Returns the packet and the authenticator the reply must be checked against.
 */
export function signedRequest(code: number, id: number, attrs: Attr[], secret: string): { packet: Buffer; authenticator: Buffer } {
  const unsigned = encodePacket(code, id, Buffer.alloc(16), attrs);
  const authenticator = md5(unsigned, Buffer.from(secret));
  return { packet: Buffer.concat([unsigned.subarray(0, 4), authenticator, unsigned.subarray(20)]), authenticator };
}

/** PAP: the password padded to 16 bytes and XORed with a chain of MD5 hashes (RFC 2865 5.2). */
export function hidePassword(password: string, secret: Buffer, requestAuth: Buffer): Buffer {
  const raw = Buffer.from(password);
  const padded = Buffer.concat([raw, Buffer.alloc((16 - (raw.length % 16)) % 16 || (raw.length === 0 ? 16 : 0))]);
  const out: Buffer[] = [];
  let prev = requestAuth;
  for (let i = 0; i < padded.length; i += 16) {
    const key = md5(Buffer.from(secret), prev);
    const block = Buffer.from(padded.subarray(i, i + 16).map((b, j) => b ^ key[j]));
    out.push(block);
    prev = block;
  }
  return Buffer.concat(out);
}

export const newId = (): number => randomBytes(1)[0];
export const newAuthenticator = (): Buffer => randomBytes(16);

export interface ParsedReply {
  code: number;
  attrs: Map<number, Buffer[]>;
  vendor: { vendor: number; type: number; value: Buffer }[];
}

/**
 * Reads a reply, refusing it unless it answers this request and is signed with the shared secret:
 * MD5(code, id, length, request authenticator, attributes, secret). Without that check anyone who
 * can send a UDP packet to the worker could forge an "accepted".
 */
export function parseReply(packet: Buffer, requestAuthenticator: Buffer, secret: string, id: number): ParsedReply {
  if (packet.length < 20 || packet.readUInt16BE(2) !== packet.length) throw new Error('Malformed RADIUS reply');
  if (packet[1] !== id) throw new Error('RADIUS reply for a different request');
  const expected = md5(packet.subarray(0, 4), requestAuthenticator, packet.subarray(20), Buffer.from(secret));
  if (!expected.equals(packet.subarray(4, 20))) throw new Error('RADIUS reply failed its authenticator check');
  const attrs = new Map<number, Buffer[]>();
  const vendor: ParsedReply['vendor'] = [];
  for (let i = 20; i < packet.length; ) {
    const t = packet[i];
    const l = packet[i + 1];
    if (l < 2 || i + l > packet.length) throw new Error('Malformed RADIUS attribute');
    const v = packet.subarray(i + 2, i + l);
    attrs.set(t, [...(attrs.get(t) ?? []), v]);
    if (t === ATTR_TYPE.vendorSpecific && v.length >= 6) {
      for (let j = 4; j + 2 <= v.length; ) {
        const subLen = v[j + 1];
        if (subLen < 2 || j + subLen > v.length) break;
        vendor.push({ vendor: v.readUInt32BE(0), type: v[j], value: v.subarray(j + 2, j + subLen) });
        j += subLen;
      }
    }
    i += l;
  }
  return { code: packet[0], attrs, vendor };
}
