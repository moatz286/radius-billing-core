import dgram from 'node:dgram';
import { ATTR_TYPE, CODE, ERROR_CAUSE, MIKROTIK_RATE_LIMIT, MIKROTIK_VENDOR, ipv4, newId, parseReply, signedRequest, u32, vendorAttr, type Attr } from './packet.js';

/** RFC 5176: routers listen for Disconnect and CoA requests on this port. */
export const COA_PORT = 3799;

export interface SessionRef {
  username: string;
  /** The router's own id for the session (Acct-Session-Id): what identifies it among a user's sessions. */
  sessionId: string;
  /** The device's address as it knows itself. Optional: the request is sent to the device anyway. */
  nasIp?: string;
}

function sessionAttrs(s: SessionRef): Attr[] {
  const attrs: Attr[] = [[ATTR_TYPE.userName, Buffer.from(s.username)], [ATTR_TYPE.acctSessionId, Buffer.from(s.sessionId)]];
  if (s.nasIp) attrs.push([ATTR_TYPE.nasIp, ipv4(s.nasIp)]);
  return attrs;
}

export interface SessionLimits {
  /** Seconds left, as Session-Timeout. */
  sessionTimeout?: number;
  /** "up/down" as RouterOS reads it, e.g. "512k/2048k". */
  rateLimit?: string;
}

export interface CoaOutcome {
  /** ack: the router did it. gone: it has no such session (already ended), which is also what we wanted. */
  result: 'ack' | 'gone' | 'nak';
  errorCause?: number;
}

export class CoaTimeout extends Error {
  constructor(host: string) {
    super(`No reply from ${host}:${COA_PORT}`);
    this.name = 'CoaTimeout';
  }
}

function exchange(host: string, port: number, code: number, attrs: Attr[], secret: string, timeoutMs: number): Promise<CoaOutcome> {
  const id = newId();
  const { packet, authenticator } = signedRequest(code, id, attrs, secret);
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const timer = setTimeout(() => {
      socket.close();
      reject(new CoaTimeout(host));
    }, timeoutMs);
    socket.once('error', (e) => {
      clearTimeout(timer);
      socket.close();
      reject(e);
    });
    socket.once('message', (msg, rinfo) => {
      clearTimeout(timer);
      socket.close();
      // A reply must come from the device we asked.
      if (rinfo.address !== host) return reject(new Error(`Reply from ${rinfo.address}, not ${host}`));
      try {
        const reply = parseReply(msg, authenticator, secret, id);
        if (reply.code === CODE.disconnectAck || reply.code === CODE.coaAck) return resolve({ result: 'ack' });
        if (reply.code !== CODE.disconnectNak && reply.code !== CODE.coaNak) return reject(new Error(`Unexpected reply code ${reply.code}`));
        const cause = reply.attrs.get(ATTR_TYPE.errorCause)?.[0]?.readUInt32BE(0);
        resolve({ result: cause === ERROR_CAUSE.sessionContextNotFound ? 'gone' : 'nak', errorCause: cause });
      } catch (e) {
        reject(e);
      }
    });
    socket.send(packet, port, host, (err) => {
      if (err) {
        clearTimeout(timer);
        socket.close();
        reject(err);
      }
    });
  });
}

/** Asks a device to end one session (Packet of Disconnect). */
export function disconnectSession(host: string, secret: string, session: SessionRef, o: { port?: number; timeoutMs?: number } = {}): Promise<CoaOutcome> {
  return exchange(host, o.port ?? COA_PORT, CODE.disconnectRequest, sessionAttrs(session), secret, o.timeoutMs ?? 3000);
}

/** Changes the limits of a session that is online, without ending it (Change of Authorization). */
export function changeSessionLimits(host: string, secret: string, session: SessionRef, limits: SessionLimits, o: { port?: number; timeoutMs?: number } = {}): Promise<CoaOutcome> {
  const attrs = sessionAttrs(session);
  if (limits.sessionTimeout !== undefined) attrs.push([ATTR_TYPE.sessionTimeout, u32(limits.sessionTimeout)]);
  if (limits.rateLimit) attrs.push(vendorAttr(MIKROTIK_VENDOR, MIKROTIK_RATE_LIMIT, Buffer.from(limits.rateLimit)));
  if (attrs.length === sessionAttrs(session).length) throw new RangeError('Nothing to change');
  return exchange(host, o.port ?? COA_PORT, CODE.coaRequest, attrs, secret, o.timeoutMs ?? 3000);
}
