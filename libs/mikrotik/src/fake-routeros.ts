import { createServer, type Server, type Socket } from 'node:net';
import { attribute, encodeSentence, SentenceDecoder } from './protocol.js';

export interface FakeRouterOptions {
  user: string;
  password: string;
  resource?: Record<string, string>;
  /** Stop answering after the login (to test timeouts). */
  silentAfterLogin?: boolean;
}

/** A stand-in RouterOS API server on a local TCP port, for tests. */
export class FakeRouterOs {
  commands: string[] = [];
  private constructor(
    private readonly server: Server,
    readonly port: number,
  ) {}

  static async start(o: FakeRouterOptions): Promise<FakeRouterOs> {
    const resource = o.resource ?? { version: '7.15.2 (stable)', 'board-name': 'hAP ax2', uptime: '1w2d3h4m5s', 'cpu-load': '7', 'free-memory': '200000000', 'total-memory': '256000000' };
    let self!: FakeRouterOs;
    const server = createServer((sock: Socket) => {
      const dec = new SentenceDecoder();
      let loggedIn = false;
      sock.on('error', () => {});
      sock.on('data', (chunk) => {
        for (const [cmd, ...words] of dec.push(chunk)) {
          const a = Object.fromEntries(words.map(attribute).filter((x): x is [string, string] => x !== null));
          self.commands.push(cmd!);
          if (cmd === '/login') {
            loggedIn = a.name === o.user && a.password === o.password;
            sock.write(loggedIn ? encodeSentence(['!done']) : Buffer.concat([encodeSentence(['!trap', '=message=cannot log in']), encodeSentence(['!done'])]));
          } else if (!loggedIn) {
            sock.write(encodeSentence(['!fatal', 'not logged in']));
            sock.end();
          } else if (o.silentAfterLogin) {
            // say nothing
          } else if (cmd === '/system/resource/print') {
            sock.write(Buffer.concat([encodeSentence(['!re', ...Object.entries(resource).map(([k, v]) => `=${k}=${v}`)]), encodeSentence(['!done'])]));
          } else {
            sock.write(Buffer.concat([encodeSentence(['!trap', '=message=no such command']), encodeSentence(['!done'])]));
          }
        }
      });
    });
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
    self = new FakeRouterOs(server, (server.address() as { port: number }).port);
    return self;
  }

  stop(): Promise<void> {
    return new Promise((res) => this.server.close(() => res()));
  }
}
