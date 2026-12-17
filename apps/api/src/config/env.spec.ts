import { describe, expect, it } from 'vitest';
import { loadEnv } from './env.js';

const base = { DATABASE_URL: 'postgresql://u:p@h/d', JWT_SECRET: 'x'.repeat(32) };

describe('loadEnv', () => {
  it('applies defaults', () => {
    expect(loadEnv(base)).toMatchObject({ NODE_ENV: 'development', PORT: 3000, TOKEN_TTL: '12h', CORS_ORIGINS: [] });
  });
  it('splits CORS origins and coerces the port', () => {
    const env = loadEnv({ ...base, PORT: '8080', CORS_ORIGINS: 'https://a.example, https://b.example,' });
    expect(env.PORT).toBe(8080);
    expect(env.CORS_ORIGINS).toEqual(['https://a.example', 'https://b.example']);
  });
  it('names every problem at once', () => {
    expect(() => loadEnv({ JWT_SECRET: 'short' })).toThrow(/DATABASE_URL[\s\S]*JWT_SECRET/);
  });
  it('rejects a secret under 32 bytes, counting bytes not characters', () => {
    expect(() => loadEnv({ ...base, JWT_SECRET: 'x'.repeat(31) })).toThrow('at least 32 bytes');
    expect(loadEnv({ ...base, JWT_SECRET: 'é'.repeat(16) }).JWT_SECRET).toHaveLength(16); // 32 bytes
  });
  it('needs a receipts bucket in production only', () => {
    const key = Buffer.alloc(32, 1).toString('base64');
    expect(() => loadEnv({ ...base, NODE_ENV: 'production', SECRET_ENCRYPTION_KEY: key })).toThrow('RECEIPTS_BUCKET is required in production');
    expect(loadEnv({ ...base, NODE_ENV: 'production', RECEIPTS_BUCKET: 'my-receipts', SECRET_ENCRYPTION_KEY: key }).RECEIPTS_BUCKET).toBe('my-receipts');
    expect(loadEnv({ ...base, NODE_ENV: 'development' }).RECEIPTS_BUCKET).toBeUndefined();
  });
  it('needs a 32-byte encryption key in production, and rejects a wrong-sized one anywhere', () => {
    const prod = { ...base, NODE_ENV: 'production', RECEIPTS_BUCKET: 'my-receipts' };
    expect(() => loadEnv(prod)).toThrow('SECRET_ENCRYPTION_KEY is required in production');
    expect(() => loadEnv({ ...base, SECRET_ENCRYPTION_KEY: 'c2hvcnQ=' })).toThrow('32 bytes');
    expect(loadEnv({ ...prod, SECRET_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64') }).NODE_ENV).toBe('production');
  });
  it('accepts a token lifetime like 30m or 12h and rejects anything else', () => {
    expect(loadEnv({ ...base, TOKEN_TTL: '30m' }).TOKEN_TTL).toBe('30m');
    for (const bad of ['forever', '12', '-5h', '1.5h', 'h']) expect(() => loadEnv({ ...base, TOKEN_TTL: bad })).toThrow('TOKEN_TTL');
  });
  it('takes an optional Redis URL', () => {
    expect(loadEnv(base).REDIS_URL).toBeUndefined();
    expect(loadEnv({ ...base, REDIS_URL: 'rediss://:pw@10.0.0.1:6379' }).REDIS_URL).toBe('rediss://:pw@10.0.0.1:6379');
    expect(() => loadEnv({ ...base, REDIS_URL: 'http://x' })).toThrow('REDIS_URL');
  });
  it('rejects a short bootstrap token', () => {
    expect(() => loadEnv({ ...base, BOOTSTRAP_TOKEN: 'short' })).toThrow('BOOTSTRAP_TOKEN');
  });
});

describe('OCR settings', () => {
  const base = { DATABASE_URL: 'postgresql://u:p@h/d', JWT_SECRET: 'x'.repeat(32) };
  it('defaults to no reader, and accepts vision or tesseract', () => {
    expect(loadEnv(base).OCR_ENGINE).toBe('none');
    expect(loadEnv({ ...base, OCR_ENGINE: 'vision' })).toMatchObject({ OCR_ENGINE: 'vision', VISION_LANGUAGE_HINTS: 'ar,en' });
    expect(loadEnv({ ...base, OCR_ENGINE: 'tesseract' }).OCR_ENGINE).toBe('tesseract');
    expect(() => loadEnv({ ...base, OCR_ENGINE: 'magic' })).toThrow('OCR_ENGINE');
    expect(() => loadEnv({ ...base, VISION_LANGUAGE_HINTS: 'Arabic' })).toThrow('VISION_LANGUAGE_HINTS');
  });
});
