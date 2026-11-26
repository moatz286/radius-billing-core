import { createHash } from 'node:crypto';

export type ImageKind = 'jpeg' | 'png' | 'webp';

export const MAX_RECEIPT_BYTES = 5 * 1024 * 1024;

export const MIME: Record<ImageKind, string> = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
export const EXT: Record<ImageKind, string> = { jpeg: 'jpg', png: 'png', webp: 'webp' };

export class ReceiptImageError extends Error {
  constructor(
    readonly code: 'empty' | 'too_large' | 'unsupported_type' | 'corrupt',
    message: string,
  ) {
    super(message);
    this.name = 'ReceiptImageError';
  }
}

/** What the bytes are, by their signature. The declared type and file name are not trusted. */
export function detectImage(b: Buffer): ImageKind | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/**
 * Removes the metadata a phone camera or editor adds: EXIF (location, device),
 * XMP, comments. JPEG segments before the image data, and PNG text/EXIF chunks.
 * The picture itself is not re-encoded, so nothing about it changes.
 */
export function stripJpegMetadata(b: Buffer): Buffer {
  const out: Buffer[] = [b.subarray(0, 2)]; // SOI
  let i = 2;
  while (i < b.length) {
    if (i + 2 > b.length || b[i] !== 0xff) throw new ReceiptImageError('corrupt', 'Not a valid JPEG');
    const marker = b[i + 1];
    if (marker === 0xd9) {
      out.push(b.subarray(i)); // EOI
      break;
    }
    if (marker === 0xda) {
      out.push(b.subarray(i)); // start of scan: the rest is image data
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      out.push(b.subarray(i, i + 2)); // markers with no length
      i += 2;
      continue;
    }
    if (i + 4 > b.length) throw new ReceiptImageError('corrupt', 'Not a valid JPEG');
    const len = b.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > b.length) throw new ReceiptImageError('corrupt', 'Not a valid JPEG');
    const drop = marker === 0xe1 /* EXIF, XMP */ || marker === 0xed /* Photoshop */ || marker === 0xfe /* comment */;
    if (!drop) out.push(b.subarray(i, i + 2 + len));
    i += 2 + len;
  }
  return Buffer.concat(out);
}

const PNG_DROP = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME']);

export function stripPngMetadata(b: Buffer): Buffer {
  const out: Buffer[] = [b.subarray(0, 8)];
  let i = 8;
  while (i + 12 <= b.length) {
    const len = b.readUInt32BE(i);
    const type = b.toString('latin1', i + 4, i + 8);
    const end = i + 12 + len;
    if (end > b.length) throw new ReceiptImageError('corrupt', 'Not a valid PNG');
    if (!PNG_DROP.has(type)) out.push(b.subarray(i, end));
    i = end;
    if (type === 'IEND') break;
  }
  return Buffer.concat(out);
}

export interface CheckedImage {
  kind: ImageKind;
  data: Buffer;
  mime: string;
  ext: string;
  /** Of the stored bytes, after metadata was removed: the same picture saved twice hashes the same. */
  sha256: string;
}

/** Validates an uploaded receipt image by its content, and removes its metadata. */
export function checkReceiptImage(input: Buffer): CheckedImage {
  if (input.length === 0) throw new ReceiptImageError('empty', 'No image was sent');
  if (input.length > MAX_RECEIPT_BYTES) throw new ReceiptImageError('too_large', 'The image is larger than 5 MB');
  const kind = detectImage(input);
  if (!kind) throw new ReceiptImageError('unsupported_type', 'Send a JPEG, PNG or WebP image');
  const data = kind === 'jpeg' ? stripJpegMetadata(input) : kind === 'png' ? stripPngMetadata(input) : input;
  return { kind, data, mime: MIME[kind], ext: EXT[kind], sha256: createHash('sha256').update(data).digest('hex') };
}
