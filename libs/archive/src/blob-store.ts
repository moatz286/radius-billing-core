import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { Storage } from '@google-cloud/storage';

export interface StoredBlob {
  data: Buffer;
  contentType: string;
}

/** Small private files (receipt images). Not for large or streamed data: see ArchiveStore. */
export interface BlobStore {
  put(key: string, data: Buffer, contentType: string): Promise<void>;
  /** Null when there is no such object. */
  get(key: string): Promise<StoredBlob | null>;
}

const TYPES: Record<string, string> = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

/** A local directory. Development and tests only. */
export class LocalDirBlobStore implements BlobStore {
  private readonly root: string;
  constructor(dir: string) {
    this.root = resolve(dir);
  }

  async put(key: string, data: Buffer): Promise<void> {
    const path = this.pathFor(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(`${path}.partial`, data);
    await rename(`${path}.partial`, path);
  }

  async get(key: string): Promise<StoredBlob | null> {
    try {
      const ext = key.split('.').pop() ?? '';
      return { data: await readFile(this.pathFor(key)), contentType: TYPES[ext] ?? 'application/octet-stream' };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  private pathFor(key: string): string {
    const path = resolve(join(this.root, key));
    if (!path.startsWith(this.root + sep)) throw new Error(`Key escapes the directory: ${key}`);
    return path;
  }
}

/** A private Cloud Storage bucket. Credentials come from the environment. */
export class GcsBlobStore implements BlobStore {
  constructor(
    private readonly bucketName: string,
    private readonly storage: Storage = new Storage(),
  ) {}

  async put(key: string, data: Buffer, contentType: string): Promise<void> {
    await this.storage.bucket(this.bucketName).file(key).save(data, { contentType, resumable: false });
  }

  async get(key: string): Promise<StoredBlob | null> {
    const file = this.storage.bucket(this.bucketName).file(key);
    try {
      const [[data], [meta]] = await Promise.all([file.download(), file.getMetadata()]);
      return { data, contentType: String(meta.contentType ?? 'application/octet-stream') };
    } catch (e) {
      if ((e as { code?: number }).code === 404) return null;
      throw e;
    }
  }
}
