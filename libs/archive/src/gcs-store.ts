import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { Storage } from '@google-cloud/storage';
import type { ArchivedObject, ArchiveStore } from './archive-store.js';
import { createByteMeter } from './byte-meter.js';

/** Archive in a Google Cloud Storage bucket. Credentials come from the environment (ADC). */
export class GcsArchiveStore implements ArchiveStore {
  constructor(
    private readonly bucketName: string,
    private readonly storage: Storage = new Storage(),
  ) {}

  async put(key: string, body: Readable): Promise<ArchivedObject> {
    const file = this.storage.bucket(this.bucketName).file(key);
    const meter = createByteMeter();
    await pipeline(
      body,
      meter.stream,
      // validation: 'md5' makes the client fail the upload if GCS disagrees.
      file.createWriteStream({ resumable: true, contentType: 'application/gzip', validation: 'md5' }),
    );
    return { uri: `gs://${this.bucketName}/${key}`, ...meter.result() };
  }

  async stat(uri: string): Promise<ArchivedObject | null> {
    const m = /^gs:\/\/([^/]+)\/(.+)$/.exec(uri);
    if (!m || m[1] !== this.bucketName) throw new Error(`Not an object in bucket ${this.bucketName}: ${uri}`);
    const file = this.storage.bucket(this.bucketName).file(m[2]);
    try {
      const [meta] = await file.getMetadata();
      if (!meta.md5Hash) throw new Error(`GCS reported no md5 for ${uri}`);
      return {
        uri,
        bytes: Number(meta.size),
        md5: Buffer.from(String(meta.md5Hash), 'base64').toString('hex'),
      };
    } catch (e) {
      if ((e as { code?: number }).code === 404) return null;
      throw e;
    }
  }
}
