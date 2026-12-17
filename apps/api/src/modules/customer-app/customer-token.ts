import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

/** A customer's session lasts this long; there is no refresh, they sign in again. */
export const CUSTOMER_TOKEN_TTL_SECONDS = 12 * 3600;

export interface CustomerClaims {
  /** The subscriber's id. */
  sub: string;
  /** A fingerprint of the password in force when the token was issued: changing the password ends every session. */
  pw: string;
  exp: number;
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/**
 * Customer tokens are not the staff's bearer tokens: they have their own key (derived from JWT_SECRET, so a staff token can never
 * pass as a customer's, nor the reverse), their own format, and they open only the /app routes.
 */
export class CustomerTokens {
  private readonly key: Buffer;

  constructor(secret: string) {
    this.key = Buffer.from(hkdfSync('sha256', secret, '', 'customer-app-v1', 32));
  }

  fingerprint(password: string): string {
    return createHmac('sha256', this.key).update(`pw:${password}`).digest('base64url').slice(0, 22);
  }

  issue(subscriberId: string, password: string, now = new Date()): { token: string; expiresAt: Date } {
    const exp = Math.floor(now.getTime() / 1000) + CUSTOMER_TOKEN_TTL_SECONDS;
    const body = b64(JSON.stringify({ sub: subscriberId, pw: this.fingerprint(password), exp } satisfies CustomerClaims));
    return { token: `${body}.${this.sign(body)}`, expiresAt: new Date(exp * 1000) };
  }

  /** The claims of a genuine, unexpired token, or null. */
  verify(token: string, now = new Date()): CustomerClaims | null {
    const [body, sig, extra] = token.split('.');
    if (!body || !sig || extra !== undefined) return null;
    const expected = Buffer.from(this.sign(body));
    const given = Buffer.from(sig);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    try {
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as Partial<CustomerClaims>;
      if (typeof claims.sub !== 'string' || typeof claims.pw !== 'string' || typeof claims.exp !== 'number') return null;
      return claims.exp * 1000 > now.getTime() ? (claims as CustomerClaims) : null;
    } catch {
      return null;
    }
  }

  private sign(body: string): string {
    return createHmac('sha256', this.key).update(body).digest('base64url');
  }
}
