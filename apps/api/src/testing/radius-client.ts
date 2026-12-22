import { createHash } from 'node:crypto';
import dgram from 'node:dgram';
import {
  ATTR_TYPE as A,
  CODE,
  MIKROTIK_RATE_LIMIT,
  MIKROTIK_VENDOR,
  encodePacket,
  hidePassword,
  ipv4,
  newAuthenticator,
  newId,
  parseReply,
  signedRequest,
  u32,
  type Attr,
} from '@app/radius';

const CHAP_PASSWORD = 3;
/** One id byte and the MD5 of id, password and challenge (the request's authenticator, when no CHAP-Challenge is sent). */
const chapAnswer = (password: string, challenge: Buffer) => {
  const id = Buffer.from([7]);
  return Buffer.concat([id, createHash('md5').update(Buffer.concat([id, Buffer.from(password), challenge])).digest()]);
};

export interface RadiusReply {
  accepted: boolean;
  code: number;
  replyMessage?: string;
  sessionTimeout?: number;
  interimInterval?: number;
  /** Mikrotik-Rate-Limit, "rx/tx" as the router reads it. */
  rateLimit?: string;
}

export interface AccountingFields {
  username: string;
  sessionId: string;
  type: 'start' | 'interim' | 'stop';
  seconds?: number;
  inputOctets?: number;
  outputOctets?: number;
  framedIp?: string;
  terminateCause?: number;
  /** Times 2^32 octets, added to both directions (what a NAS sends past 4 GiB). */
  gigawords?: number;
}

/**
 * A RADIUS client for tests: PAP login and accounting over UDP, with replies verified. It uses the
 * same codec (@app/radius) the net-worker uses to talk to routers, so a real FreeRADIUS exercises it.
 */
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
          const r = parseReply(msg, requestAuth, this.secret, id);
          const first = (t: number) => r.attrs.get(t)?.[0];
          resolve({
            accepted: r.code === CODE.accessAccept || r.code === CODE.accountingResponse,
            code: r.code,
            replyMessage: first(A.replyMessage)?.toString(),
            sessionTimeout: first(A.sessionTimeout)?.readUInt32BE(0),
            interimInterval: first(A.acctInterim)?.readUInt32BE(0),
            rateLimit: r.vendor.find((x) => x.vendor === MIKROTIK_VENDOR && x.type === MIKROTIK_RATE_LIMIT)?.value.toString(),
          });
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

  /** `chap`: the way a hotspot page that hashes the password logs in. */
  login(o: { username: string; password: string; mac?: string; chap?: boolean }): Promise<RadiusReply> {
    const id = newId();
    const auth = newAuthenticator();
    const attrs: Attr[] = [
      [A.userName, Buffer.from(o.username)],
      o.chap ? [CHAP_PASSWORD, chapAnswer(o.password, auth)] : [A.userPassword, hidePassword(o.password, Buffer.from(this.secret), auth)],
      [A.nasIp, ipv4(this.nasIp)],
      [A.nasIdentifier, Buffer.from('test-nas')],
      [A.calledStation, Buffer.from('AA-BB-CC-00-00-01')],
      [A.callingStation, Buffer.from(o.mac ?? 'DE-AD-BE-EF-00-01')],
    ];
    // An Access-Request carries a random authenticator, which the reply is checked against.
    return this.send(this.ports.auth, encodePacket(CODE.accessRequest, id, auth, attrs), auth, id);
  }

  account(o: AccountingFields): Promise<RadiusReply> {
    const id = newId();
    const status = { start: 1, stop: 2, interim: 3 }[o.type];
    const attrs: Attr[] = [
      [A.acctStatusType, u32(status)],
      [A.acctSessionId, Buffer.from(o.sessionId)],
      [A.userName, Buffer.from(o.username)],
      [A.nasIp, ipv4(this.nasIp)],
      [A.calledStation, Buffer.from('AA-BB-CC-00-00-01')],
      [A.callingStation, Buffer.from('DE-AD-BE-EF-00-01')],
    ];
    if (o.framedIp) attrs.push([A.framedIp, ipv4(o.framedIp)]);
    if (o.seconds !== undefined) attrs.push([A.acctSessionTime, u32(o.seconds)]);
    if (o.inputOctets !== undefined) attrs.push([A.acctInputOctets, u32(o.inputOctets)]);
    if (o.outputOctets !== undefined) attrs.push([A.acctOutputOctets, u32(o.outputOctets)]);
    if (o.gigawords) attrs.push([A.acctInputGigawords, u32(o.gigawords)], [A.acctOutputGigawords, u32(o.gigawords)]);
    if (o.terminateCause !== undefined) attrs.push([A.acctTerminateCause, u32(o.terminateCause)]);
    const { packet, authenticator } = signedRequest(CODE.accountingRequest, id, attrs, this.secret);
    return this.send(this.ports.acct, packet, authenticator, id);
  }
}
