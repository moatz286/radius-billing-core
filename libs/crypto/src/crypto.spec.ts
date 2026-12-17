import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SecretBox } from './crypto.service.js';

const key = () => randomBytes(32).toString('base64');

describe('SecretBox', () => {
  it('round-trips a value, including unicode', () => {
    const box = new SecretBox(key());
    for (const v of ['router-pass', 'كلمة سر 123', '', 'x'.repeat(1000)]) expect(box.decrypt(box.encrypt(v))).toBe(v);
  });
  it('never stores the value in the clear, and uses a new nonce each time', () => {
    const box = new SecretBox(key());
    const a = box.encrypt('router-pass');
    const b = box.encrypt('router-pass');
    expect(a).not.toContain('router-pass');
    expect(a).not.toBe(b);
    expect(a.startsWith('v1:')).toBe(true);
  });
  it('refuses a value that was altered', () => {
    const box = new SecretBox(key());
    const [v, iv, tag, data] = box.encrypt('router-pass').split(':');
    const flipped = Buffer.from(data, 'base64url');
    flipped[0] ^= 1;
    expect(() => box.decrypt([v, iv, tag, flipped.toString('base64url')].join(':'))).toThrow();
  });
  it('refuses a value encrypted with another key', () => {
    const stored = new SecretBox(key()).encrypt('router-pass');
    expect(() => new SecretBox(key()).decrypt(stored)).toThrow();
  });
  it('refuses a malformed value and a wrong-sized key', () => {
    expect(() => new SecretBox(key()).decrypt('plain text')).toThrow('Unrecognised');
    expect(() => new SecretBox('c2hvcnQ=')).toThrow('32 bytes');
  });
});
