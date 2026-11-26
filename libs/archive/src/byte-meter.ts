import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';

/** Passes bytes through unchanged while counting them and hashing them (md5). */
export function createByteMeter(): { stream: Transform; result(): { bytes: number; md5: string } } {
  const hash = createHash('md5');
  let bytes = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  return { stream, result: () => ({ bytes, md5: hash.copy().digest('hex') }) };
}
