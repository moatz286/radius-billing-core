import { connect as tcpConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { attribute, encodeSentence, parseDuration, SentenceDecoder } from './protocol.js';

export class RouterOsError extends Error {
  constructor(
    message: string,
    /** unreachable: no connection or no answer. refused: the router said no (bad login, no permission). */
    readonly kind: 'unreachable' | 'refused' | 'protocol',
  ) {
    super(message);
    this.name = 'RouterOsError';
  }
}

export interface RouterOsConnectOptions {
  host: string;
  /** 8729 (api-ssl) by default; 8728 is the plain API and is used only with tls: false. */
  port?: number;
  user: string;
  password: string;
  /** Default true. */
  tls?: boolean;
  /**
   * Check the router's certificate. Default false: a router's own certificate is self-signed, and
   * this connection runs inside the WireGuard tunnel to a device already identified by its key.
   */
  rejectUnauthorized?: boolean;
  timeoutMs?: number;
}

export type Row = Record<string, string>;

/** A minimal RouterOS API client: log in, run a command, read its rows. One command at a time. */
export class RouterOsClient {
  private readonly decoder = new SentenceDecoder();
  private readonly queue: string[][] = [];
  private waiter: ((s: string[]) => void) | null = null;
  private failure: RouterOsError | null = null;
  private onFail: ((e: RouterOsError) => void) | null = null;

  private constructor(
    private readonly socket: Socket,
    private readonly timeoutMs: number,
  ) {
    socket.on('data', (chunk: Buffer) => {
      try {
        for (const s of this.decoder.push(chunk)) this.deliver(s);
      } catch (e) {
        this.fail(new RouterOsError((e as Error).message, 'protocol'));
      }
    });
    socket.on('error', (e) => this.fail(new RouterOsError(e.message, 'unreachable')));
    socket.on('close', () => this.fail(new RouterOsError('The connection closed', 'unreachable')));
  }

  static async open(o: RouterOsConnectOptions): Promise<RouterOsClient> {
    const timeoutMs = o.timeoutMs ?? 5000;
    const port = o.port ?? 8729;
    const socket = await new Promise<Socket>((resolve, reject) => {
      const timer = setTimeout(() => {
        s.destroy();
        reject(new RouterOsError(`No connection to ${o.host}:${port} within ${timeoutMs} ms`, 'unreachable'));
      }, timeoutMs);
      const ready = () => {
        clearTimeout(timer);
        resolve(s);
      };
      const s: Socket =
        o.tls === false
          ? tcpConnect({ host: o.host, port }, ready)
          : tlsConnect({ host: o.host, port, rejectUnauthorized: o.rejectUnauthorized ?? false }, ready);
      s.once('error', (e) => {
        clearTimeout(timer);
        reject(new RouterOsError(e.message, 'unreachable'));
      });
    });
    const client = new RouterOsClient(socket, timeoutMs);
    try {
      await client.login(o.user, o.password);
    } catch (e) {
      client.close();
      throw e;
    }
    return client;
  }

  private async login(user: string, password: string): Promise<void> {
    try {
      const rows = await this.run('/login', { name: user, password });
      if (rows.some((r) => 'ret' in r)) throw new RouterOsError('RouterOS older than 6.43 is not supported', 'protocol');
    } catch (e) {
      if (e instanceof RouterOsError && e.kind === 'refused') throw new RouterOsError('The router refused the login', 'refused');
      throw e;
    }
  }

  /** Runs one command, returns its rows. A !trap becomes a RouterOsError('refused'). */
  async run(command: string, attrs: Record<string, string> = {}): Promise<Row[]> {
    this.socket.write(encodeSentence([command, ...Object.entries(attrs).map(([k, v]) => `=${k}=${v}`)]));
    const rows: Row[] = [];
    let trap: string | null = null;
    for (;;) {
      const s = await this.next();
      const [kind, ...rest] = s;
      if (kind === '!re') {
        rows.push(Object.fromEntries(rest.map(attribute).filter((a): a is [string, string] => a !== null)));
      } else if (kind === '!trap') {
        trap = Object.fromEntries(rest.map(attribute).filter((a): a is [string, string] => a !== null)).message ?? 'The router refused the command';
      } else if (kind === '!done') {
        if (trap !== null) throw new RouterOsError(trap, 'refused');
        const ret = Object.fromEntries(rest.map(attribute).filter((a): a is [string, string] => a !== null));
        if (Object.keys(ret).length) rows.push(ret);
        return rows;
      } else if (kind === '!fatal') {
        throw new RouterOsError(rest.join(' ') || 'The router closed the session', 'protocol');
      }
    }
  }

  close(): void {
    this.socket.destroy();
  }

  private deliver(s: string[]): void {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(s);
    } else {
      this.queue.push(s);
    }
  }

  private fail(e: RouterOsError): void {
    if (this.failure) return;
    this.failure = e;
    this.onFail?.(e);
  }

  private next(): Promise<string[]> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        this.onFail = null;
        reject(new RouterOsError(`No answer within ${this.timeoutMs} ms`, 'unreachable'));
      }, this.timeoutMs);
      this.waiter = (s) => {
        clearTimeout(timer);
        this.onFail = null;
        resolve(s);
      };
      this.onFail = (e) => {
        clearTimeout(timer);
        this.waiter = null;
        reject(e);
      };
    });
  }
}

export interface RouterHealth {
  version: string;
  boardName: string;
  uptimeSeconds: number;
  cpuLoad: number;
  freeMemory: number;
  totalMemory: number;
}

/** Connects, reads /system/resource, disconnects. Throws RouterOsError. */
export async function probeRouter(o: RouterOsConnectOptions): Promise<RouterHealth> {
  const client = await RouterOsClient.open(o);
  try {
    const [r] = await client.run('/system/resource/print');
    if (!r) throw new RouterOsError('The router returned no system resource', 'protocol');
    return {
      version: r.version ?? '',
      boardName: r['board-name'] ?? '',
      uptimeSeconds: r.uptime ? parseDuration(r.uptime) : 0,
      cpuLoad: Number(r['cpu-load'] ?? 0),
      freeMemory: Number(r['free-memory'] ?? 0),
      totalMemory: Number(r['total-memory'] ?? 0),
    };
  } finally {
    client.close();
  }
}
