import { randomInt } from 'node:crypto';

/** No 0/O, 1/I/L, 5/S, 2/Z: a printed code must survive being read aloud and typed on a phone. */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRTUVWXY346789';

/** Digits only, for cards that are typed on a phone keypad. 0 and 1 are kept: a number is not confused with a letter. */
export const NUMERIC_ALPHABET = '0123456789';

export interface CodeOptions {
  /** Characters after the prefix. 8 gives 27^8 ≈ 2.8e11 codes (letters) or 1e8 (digits). */
  length?: number;
  prefix?: string;
  /** `numeric` makes the part after the prefix digits only. Default `letters` (the unambiguous letters and digits). */
  charset?: 'letters' | 'numeric';
}

/** One random code from the system's secure random source. */
export function generateCode({ length = 8, prefix = '', charset = 'letters' }: CodeOptions = {}): string {
  if (!Number.isInteger(length) || length < 6 || length > 20) throw new RangeError('length must be an integer from 6 to 20');
  if (!/^[A-Z0-9]{0,6}$/.test(prefix)) throw new RangeError('prefix must be up to 6 capital letters or digits');
  if (charset === 'numeric' && !/^\d*$/.test(prefix)) throw new RangeError('a numeric code takes a digits-only prefix');
  const alphabet = charset === 'numeric' ? NUMERIC_ALPHABET : CODE_ALPHABET;
  let code = prefix;
  for (let i = 0; i < length; i++) code += alphabet[randomInt(alphabet.length)];
  return code;
}

/** `count` distinct codes. A collision inside the set is drawn again; a clash with existing vouchers is the caller's to retry. */
export function generateCodes(count: number, options: CodeOptions = {}): string[] {
  if (!Number.isInteger(count) || count < 1 || count > 10_000) throw new RangeError('count must be an integer from 1 to 10000');
  const codes = new Set<string>();
  while (codes.size < count) codes.add(generateCode(options));
  return [...codes];
}
