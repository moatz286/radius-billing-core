import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeRouterOs } from './fake-routeros.js';
import { attribute, encodeLength, encodeSentence, parseDuration, SentenceDecoder } from './protocol.js';
import { probeRouter, RouterOsClient, RouterOsError } from './routeros-client.js';

describe('wire format', () => {
  it('encodes lengths in 1 to 5 bytes, at each boundary', () => {
    expect([...encodeLength(0)]).toEqual([0]);
    expect([...encodeLength(0x7f)]).toEqual([0x7f]);
    expect([...encodeLength(0x80)]).toEqual([0x80, 0x80]);
    expect([...encodeLength(0x3fff)]).toEqual([0xbf, 0xff]);
    expect([...encodeLength(0x4000)]).toEqual([0xc0, 0x40, 0x00]);
    expect([...encodeLength(0x1fffff)]).toEqual([0xdf, 0xff, 0xff]);
    expect([...encodeLength(0x200000)]).toEqual([0xe0, 0x20, 0x00, 0x00]);
    expect([...encodeLength(0x10000000)]).toEqual([0xf0, 0x10, 0x00, 0x00, 0x00]);
  });
  it('round-trips sentences, including long and non-ASCII words, in any chunking', () => {
    const sentences = [['/login', '=name=admin'], ['!re', `=comment=${'x'.repeat(300)}`, '=name=راوتر'], ['!done']];
    const bytes = Buffer.concat(sentences.map(encodeSentence));
    for (const size of [1, 3, 7, bytes.length]) {
      const dec = new SentenceDecoder();
      const got: string[][] = [];
      for (let i = 0; i < bytes.length; i += size) got.push(...dec.push(bytes.subarray(i, i + size)));
      expect(got).toEqual(sentences);
    }
  });
  it('refuses an oversized word instead of buffering it', () => {
    expect(() => new SentenceDecoder().push(Buffer.from([0xf0, 0x7f, 0xff, 0xff, 0xff]))).toThrow(/oversized/);
  });
  it('reads attributes and durations', () => {
    expect(attribute('=name=a=b')).toEqual(['name', 'a=b']);
    expect(attribute('=flag=')).toEqual(['flag', '']);
    expect(attribute('.tag=1')).toBeNull();
    expect(parseDuration('1w2d3h4m5s')).toBe(604_800 + 2 * 86_400 + 3 * 3600 + 4 * 60 + 5);
    expect(parseDuration('45s')).toBe(45);
    expect(() => parseDuration('soon')).toThrow();
  });
});

describe('RouterOS client', () => {
  let router: FakeRouterOs;
  const base = () => ({ host: '127.0.0.1', port: router.port, user: 'api', password: 'pw', tls: false, timeoutMs: 400 });
  beforeAll(async () => {
    router = await FakeRouterOs.start({ user: 'api', password: 'pw' });
  });
  afterAll(() => router.stop());

  it('logs in and reads the health of the router', async () => {
    expect(await probeRouter(base())).toEqual({ version: '7.15.2 (stable)', boardName: 'hAP ax2', uptimeSeconds: 788_645, cpuLoad: 7, freeMemory: 200_000_000, totalMemory: 256_000_000 });
  });
  it('says the router refused a wrong password, without echoing it', async () => {
    const err = await probeRouter({ ...base(), password: 'wrong' }).catch((e) => e);
    expect(err).toBeInstanceOf(RouterOsError);
    expect(err).toMatchObject({ kind: 'refused', message: 'The router refused the login' });
    expect(String(err.message)).not.toContain('wrong');
  });
  it('turns a !trap into a refusal and keeps the connection usable', async () => {
    const c = await RouterOsClient.open(base());
    await expect(c.run('/nope')).rejects.toMatchObject({ kind: 'refused', message: 'no such command' });
    expect(await c.run('/system/resource/print')).toHaveLength(1);
    c.close();
  });
  it('reports a closed port as unreachable', async () => {
    const dead = await FakeRouterOs.start({ user: 'a', password: 'b' });
    const port = dead.port;
    await dead.stop();
    await expect(probeRouter({ ...base(), port })).rejects.toMatchObject({ kind: 'unreachable' });
  });
  it('reports a router that stops answering as unreachable, within the timeout', async () => {
    const quiet = await FakeRouterOs.start({ user: 'api', password: 'pw', silentAfterLogin: true });
    const started = Date.now();
    await expect(probeRouter({ ...base(), port: quiet.port })).rejects.toMatchObject({ kind: 'unreachable', message: expect.stringContaining('No answer') });
    expect(Date.now() - started).toBeLessThan(2000);
    await quiet.stop();
  });
});
