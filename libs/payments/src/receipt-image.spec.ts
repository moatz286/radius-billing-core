import { describe, expect, it } from 'vitest';
import { ReceiptImageError, checkReceiptImage, detectImage, stripJpegMetadata, stripPngMetadata } from './receipt-image.js';

const u16 = (n: number) => Buffer.from([n >> 8, n & 0xff]);
const seg = (marker: number, payload: Buffer) => Buffer.concat([Buffer.from([0xff, marker]), u16(payload.length + 2), payload]);

/** A tiny JPEG-shaped file: SOI, JFIF, EXIF, comment, scan, EOI. */
const jpeg = () =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, Buffer.from('JFIF\0')),
    seg(0xe1, Buffer.from('Exif\0\0GPS-LOCATION-HERE')),
    seg(0xfe, Buffer.from('made on my phone')),
    seg(0xda, Buffer.from([0, 1, 2])), // start of scan
    Buffer.from('IMAGEDATA'),
    Buffer.from([0xff, 0xd9]),
  ]);

const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]); // crc not checked here
};
const png = () =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', Buffer.alloc(13)),
    chunk('eXIf', Buffer.from('GPS-LOCATION-HERE')),
    chunk('tEXt', Buffer.from('Comment\0secret')),
    chunk('IDAT', Buffer.from('PIXELS')),
    chunk('IEND', Buffer.alloc(0)),
  ]);

describe('detectImage', () => {
  it('goes by the bytes, not the name', () => {
    expect(detectImage(jpeg())).toBe('jpeg');
    expect(detectImage(png())).toBe('png');
    expect(detectImage(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]))).toBe('webp');
    expect(detectImage(Buffer.from('<?php echo 1; ?>'))).toBeNull();
    expect(detectImage(Buffer.from('%PDF-1.7'))).toBeNull();
    expect(detectImage(Buffer.from('GIF89a'))).toBeNull();
  });
});

describe('metadata removal', () => {
  it('drops EXIF and comments from a JPEG and keeps the picture', () => {
    const out = stripJpegMetadata(jpeg());
    expect(out.includes(Buffer.from('GPS-LOCATION-HERE'))).toBe(false);
    expect(out.includes(Buffer.from('made on my phone'))).toBe(false);
    expect(out.includes(Buffer.from('JFIF'))).toBe(true);
    expect(out.includes(Buffer.from('IMAGEDATA'))).toBe(true);
    expect(out.subarray(0, 2).equals(Buffer.from([0xff, 0xd8]))).toBe(true);
    expect(out.subarray(-2).equals(Buffer.from([0xff, 0xd9]))).toBe(true);
  });
  it('drops EXIF and text chunks from a PNG and keeps the picture', () => {
    const out = stripPngMetadata(png());
    expect(out.includes(Buffer.from('GPS-LOCATION-HERE'))).toBe(false);
    expect(out.includes(Buffer.from('secret'))).toBe(false);
    expect(out.includes(Buffer.from('PIXELS'))).toBe(true);
    expect(out.includes(Buffer.from('IEND'))).toBe(true);
  });
  it('rejects a truncated JPEG instead of passing it on', () => {
    expect(() => stripJpegMetadata(jpeg().subarray(0, 12))).toThrow(ReceiptImageError);
  });
});

describe('checkReceiptImage', () => {
  it('returns the cleaned bytes with their hash and type', () => {
    const r = checkReceiptImage(jpeg());
    expect(r).toMatchObject({ kind: 'jpeg', mime: 'image/jpeg', ext: 'jpg' });
    expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.data.includes(Buffer.from('GPS-LOCATION-HERE'))).toBe(false);
  });
  it('hashes the same picture the same, whatever metadata it carried', () => {
    const plain = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from('JFIF\0')), seg(0xda, Buffer.from([0, 1, 2])), Buffer.from('IMAGEDATA'), Buffer.from([0xff, 0xd9])]);
    expect(checkReceiptImage(jpeg()).sha256).toBe(checkReceiptImage(plain).sha256);
  });
  it('refuses empty, oversized, and non-image uploads', () => {
    expect(() => checkReceiptImage(Buffer.alloc(0))).toThrow(/No image/);
    expect(() => checkReceiptImage(Buffer.concat([jpeg(), Buffer.alloc(5 * 1024 * 1024)]))).toThrow(/5 MB/);
    expect(() => checkReceiptImage(Buffer.from('MZ\x90\x00 an executable'))).toThrow(/JPEG, PNG or WebP/);
  });
});
