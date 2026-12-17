/**
 * The RouterOS API wire format: a sentence is a list of words, each prefixed by its length, ended by an
 * empty word. A reply sentence starts with !re (a row), !done, !trap (an error) or !fatal.
 */

export function encodeLength(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  if (n < 0x4000) return Buffer.from([(n >> 8) | 0x80, n & 0xff]);
  if (n < 0x200000) return Buffer.from([(n >> 16) | 0xc0, (n >> 8) & 0xff, n & 0xff]);
  if (n < 0x10000000) return Buffer.from([(n >> 24) | 0xe0, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
  return Buffer.from([0xf0, (n >> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
}

export function encodeSentence(words: string[]): Buffer {
  const parts: Buffer[] = [];
  for (const w of words) {
    const b = Buffer.from(w, 'utf8');
    parts.push(encodeLength(b.length), b);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

/** Turns a byte stream into sentences. Bytes may arrive in any pieces. */
export class SentenceDecoder {
  private buf: Buffer = Buffer.alloc(0);
  private words: string[] = [];
  /** A peer that sends a longer word than this is misbehaving. */
  static readonly MAX_WORD = 1 << 20;

  /** Returns every sentence completed by these bytes. Throws on a length it will not accept. */
  push(chunk: Buffer): string[][] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: string[][] = [];
    for (;;) {
      const head = readLength(this.buf);
      if (head === 'short') break;
      if (head.length > SentenceDecoder.MAX_WORD) throw new Error('RouterOS sent an oversized word');
      if (this.buf.length < head.size + head.length) break;
      const word = this.buf.subarray(head.size, head.size + head.length).toString('utf8');
      this.buf = this.buf.subarray(head.size + head.length);
      if (head.length === 0) {
        out.push(this.words);
        this.words = [];
      } else {
        this.words.push(word);
      }
    }
    return out;
  }
}

function readLength(b: Buffer): { length: number; size: number } | 'short' {
  if (b.length === 0) return 'short';
  const c = b[0]!;
  const need = c < 0x80 ? 1 : c < 0xc0 ? 2 : c < 0xe0 ? 3 : c < 0xf0 ? 4 : 5;
  if (b.length < need) return 'short';
  switch (need) {
    case 1: return { length: c, size: 1 };
    case 2: return { length: ((c & 0x3f) << 8) | b[1]!, size: 2 };
    case 3: return { length: ((c & 0x1f) << 16) | (b[1]! << 8) | b[2]!, size: 3 };
    case 4: return { length: ((c & 0x0f) << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!, size: 4 };
    default: return { length: b.readUInt32BE(1), size: 5 };
  }
}

/** "=name=value" -> [name, value]. Words that are not attributes (.tag=, !re) return null. */
export function attribute(word: string): [string, string] | null {
  if (!word.startsWith('=')) return null;
  const i = word.indexOf('=', 1);
  return i === -1 ? [word.slice(1), ''] : [word.slice(1, i), word.slice(i + 1)];
}

/** "1w2d3h4m5s" -> seconds. RouterOS prints durations this way. */
export function parseDuration(s: string): number {
  const re = /(\d+)([wdhms])/g;
  const unit = { w: 604_800, d: 86_400, h: 3600, m: 60, s: 1 } as const;
  let total = 0;
  let any = false;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    total += Number(m[1]) * unit[m[2] as keyof typeof unit];
    any = true;
  }
  if (!any) throw new Error(`Not a RouterOS duration: ${s}`);
  return total;
}
