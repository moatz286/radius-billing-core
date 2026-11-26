import type { Readable } from 'node:stream';

/** An object as the store holds it. md5 is lowercase hex of the stored bytes. */
export interface ArchivedObject {
  uri: string;
  bytes: number;
  md5: string;
}

/** Where retired data is kept. Deliberately small: put it, then look at it again. */
export interface ArchiveStore {
  /** Stores the stream under `key`; resolves once it is durable. */
  put(key: string, body: Readable): Promise<ArchivedObject>;
  /**
   * What the store holds for `uri` right now, measured by the store itself, not
   * what `put` reported earlier. Null when the object does not exist. Retention
   * compares this with its ledger before it drops anything.
   */
  stat(uri: string): Promise<ArchivedObject | null>;
}
