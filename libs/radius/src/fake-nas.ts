import { createHash } from 'node:crypto';
import dgram from 'node:dgram';

/** Test double for a router's RADIUS "incoming" listener (Disconnect and CoA, RFC 5176). Not shipped. */

export interface SeenRequest {
  code: number;
  attrs: Map<number, Buffer[]>;
  /** The vendor-specific payloads, as [vendorId, subType, value]. */
  vendor: [number, number, Buffer][];
  /** False when the request's authenticator was not what the shared secret requires. */
  signedCorrectly: boolean;
}

export type FakeAnswer = 'ack' | 'silent' | { nak: number } | 'wrong-secret';

const md5 = (...parts: Buffer[]) => createHash('md5').update(Buffer.concat(parts)).digest();

export class FakeNas {
  readonly requests: SeenRequest[] = [];

  private constructor(
    private readonly socket: dgram.Socket,
    readonly port: number,
  ) {}

  static async start(secret: string, answer: (req: SeenRequest) => FakeAnswer = () => 'ack'): Promise<FakeNas> {
    const socket = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
    const nas = new FakeNas(socket, (socket.address() as { port: number }).port);
    socket.on('message', (msg, rinfo) => {
      const attrs = new Map<number, Buffer[]>();
      const vendor: SeenRequest['vendor'] = [];
      for (let i = 20; i < msg.length; ) {
        const t = msg[i];
        const l = msg[i + 1];
        const v = msg.subarray(i + 2, i + l);
        attrs.set(t, [...(attrs.get(t) ?? []), v]);
        if (t === 26) vendor.push([v.readUInt32BE(0), v[4], v.subarray(6, 4 + v[5])]);
        i += l;
      }
      // RFC 5176 2.3, written out plainly: MD5(Code + ID + Length + 16 zero octets + Attributes + Secret).
      const expected = md5(msg.subarray(0, 4), Buffer.alloc(16), msg.subarray(20), Buffer.from(secret));
      const req: SeenRequest = { code: msg[0], attrs, vendor, signedCorrectly: expected.equals(msg.subarray(4, 20)) };
      nas.requests.push(req);
      const a = answer(req);
      if (a === 'silent') return;
      const isDisconnect = msg[0] === 40;
      const code = a === 'ack' || a === 'wrong-secret' ? (isDisconnect ? 41 : 44) : isDisconnect ? 42 : 45;
      const body = typeof a === 'object' ? Buffer.concat([Buffer.from([101, 6]), Buffer.from([0, 0, a.nak >> 8, a.nak & 255])]) : Buffer.alloc(0);
      const head = Buffer.alloc(4);
      head[0] = code;
      head[1] = msg[1];
      head.writeUInt16BE(20 + body.length, 2);
      // RFC 2865 3: MD5(Code + ID + Length + Request Authenticator + Attributes + Secret).
      const signWith = a === 'wrong-secret' ? 'not-the-secret' : secret;
      const auth = md5(head, msg.subarray(4, 20), body, Buffer.from(signWith));
      socket.send(Buffer.concat([head, auth, body]), rinfo.port, rinfo.address);
    });
    return nas;
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.socket.close(() => resolve()));
  }
}
