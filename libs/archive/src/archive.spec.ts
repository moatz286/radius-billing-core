import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCsvRowCounter } from './csv-row-counter.js';
import { LocalDirArchiveStore } from './local-dir-store.js';

const count = async (text: string, chunkSize = 7) => {
  const c = createCsvRowCounter();
  const chunks = text.match(new RegExp(`[\\s\\S]{1,${chunkSize}}`, 'g')) ?? [];
  await pipeline(Readable.from(chunks.map((s) => Buffer.from(s))), c.stream, async (src) => {
    for await (const _ of src) void _;
  });
  return c.records();
};

describe('createCsvRowCounter', () => {
  it('counts records, header included', async () => {
    expect(await count('a,b\n1,2\n3,4\n')).toBe(3);
  });
  it('ignores newlines inside quoted fields, across chunk boundaries', async () => {
    const csv = 'a,b\n1,"line one\nline two"\n2,"x""y\nz"\n';
    for (const size of [1, 2, 5, 100]) expect(await count(csv, size)).toBe(3);
  });
  it('counts a last record with no trailing newline', async () => {
    expect(await count('a,b\n1,2')).toBe(2);
  });
  it('counts nothing for empty input', async () => {
    expect(await count('')).toBe(0);
  });
});

describe('LocalDirArchiveStore', () => {
  let dir: string;
  let store: LocalDirArchiveStore;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'archive-'));
    store = new LocalDirArchiveStore(dir);
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('stores a stream and reports what it stored', async () => {
    const put = await store.put('radacct/p.csv.gz', Readable.from([Buffer.from('hello'), Buffer.from(' world')]));
    expect(put.bytes).toBe(11);
    expect(put.md5).toBe('5eb63bbbe01eeed093cb22bb8f5acdc3');
    expect(await store.stat(put.uri)).toEqual(put);
  });

  it('stat measures the bytes on disk, so tampering is visible', async () => {
    const put = await store.put('p.bin', Readable.from([Buffer.from('original')]));
    await writeFile(new URL(put.uri), 'tampered');
    const now = await store.stat(put.uri);
    expect(now?.md5).not.toBe(put.md5);
  });

  it('returns null for a missing object', async () => {
    const put = await store.put('p.bin', Readable.from([Buffer.from('x')]));
    await rm(new URL(put.uri));
    expect(await store.stat(put.uri)).toBeNull();
  });

  it('refuses keys that escape the directory', async () => {
    await expect(store.put('../outside', Readable.from([Buffer.from('x')]))).rejects.toThrow('escapes');
  });

  it('stores gzip output intact', async () => {
    const put = await store.put('p.gz', Readable.from([Buffer.from('a,b\n1,2\n')]).pipe(createGzip()));
    expect(put.bytes).toBeGreaterThan(0);
  });
});
