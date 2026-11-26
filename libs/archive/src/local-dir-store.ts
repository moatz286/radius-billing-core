import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, stat as fsStat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Readable } from 'node:stream';
import type { ArchivedObject, ArchiveStore } from './archive-store.js';
import { createByteMeter } from './byte-meter.js';

/** Archive in a local directory. For development and tests, not production. */
export class LocalDirArchiveStore implements ArchiveStore {
  private readonly root: string;

  constructor(dir: string) {
    this.root = resolve(dir);
  }

  async put(key: string, body: Readable): Promise<ArchivedObject> {
    const path = this.pathFor(key);
    await mkdir(dirname(path), { recursive: true });
    const meter = createByteMeter();
    const partial = `${path}.partial`;
    await pipeline(body, meter.stream, createWriteStream(partial));
    await rename(partial, path); // never leave a half-written object under the real name
    return { uri: pathToFileURL(path).href, ...meter.result() };
  }

  async stat(uri: string): Promise<ArchivedObject | null> {
    const path = this.pathFromUri(uri);
    try {
      const info = await fsStat(path);
      // Re-read the bytes: the point is to verify what is on disk now.
      const hash = createHash('md5');
      await pipeline(
        createReadStream(path),
        new Writable({
          write(chunk: Buffer, _enc, cb) {
            hash.update(chunk);
            cb();
          },
        }),
      );
      return { uri, bytes: info.size, md5: hash.digest('hex') };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  private pathFor(key: string): string {
    const path = resolve(join(this.root, key));
    if (path !== this.root && !path.startsWith(this.root + sep)) {
      throw new Error(`Archive key escapes the archive directory: ${key}`);
    }
    return path;
  }

  private pathFromUri(uri: string): string {
    const path = fileURLToPath(uri);
    if (!path.startsWith(this.root + sep)) throw new Error(`URI is outside the archive directory: ${uri}`);
    return path;
  }
}
