import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';

const VERSION = 'v1';

/**
 * Encrypts small secrets before they are stored (the passwords RouterOS devices are managed with).
 * AES-256-GCM: a fresh random nonce per value, and the tag makes tampering detectable. The stored
 * form is "v1:<nonce>:<tag>:<ciphertext>", each part base64url, so the format can change later.
 */
export class SecretBox {
  private readonly key: Buffer;

  /** @param keyBase64 32 random bytes, base64 (openssl rand -base64 32). */
  constructor(keyBase64: string) {
    const key = Buffer.from(keyBase64, 'base64');
    if (key.length !== 32) throw new Error('The encryption key must be 32 bytes (openssl rand -base64 32)');
    this.key = key;
  }

  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return [VERSION, iv, cipher.getAuthTag(), data].map((p) => (typeof p === 'string' ? p : p.toString('base64url'))).join(':');
  }

  /** Throws when the value was altered, or was encrypted with a different key. */
  decrypt(stored: string): string {
    const [version, iv, tag, data] = stored.split(':');
    if (version !== VERSION || !iv || !tag || data === undefined) throw new Error('Unrecognised encrypted value');
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
  }
}

@Injectable()
export class CryptoService {
  private box: SecretBox | null = null;

  /** Null when no key is configured: callers must say so instead of storing a secret in the clear. */
  get isConfigured(): boolean {
    return !!process.env.SECRET_ENCRYPTION_KEY;
  }

  encrypt(plain: string): string {
    return this.getBox().encrypt(plain);
  }

  decrypt(stored: string): string {
    return this.getBox().decrypt(stored);
  }

  private getBox(): SecretBox {
    const key = process.env.SECRET_ENCRYPTION_KEY;
    if (!key) throw new Error('SECRET_ENCRYPTION_KEY is not set');
    return (this.box ??= new SecretBox(key));
  }
}
