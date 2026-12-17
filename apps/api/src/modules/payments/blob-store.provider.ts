import { GcsBlobStore, LocalDirBlobStore, type BlobStore } from '@app/archive';
import { loadEnv } from '../../config/env.js';

export const RECEIPT_STORE = Symbol('RECEIPT_STORE');

/** Receipts go to a private bucket in production, a directory in development. */
export const receiptStoreProvider = {
  provide: RECEIPT_STORE,
  useFactory: (): BlobStore => {
    const env = loadEnv();
    if (env.RECEIPTS_BUCKET) return new GcsBlobStore(env.RECEIPTS_BUCKET);
    return new LocalDirBlobStore(env.RECEIPTS_DIR ?? '.receipts');
  },
};
