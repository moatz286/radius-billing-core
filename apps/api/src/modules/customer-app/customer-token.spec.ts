import { describe, expect, it } from 'vitest';
import { CUSTOMER_TOKEN_TTL_SECONDS, CustomerTokens } from './customer-token.js';

const SECRET = 'a-test-secret-that-is-long-enough-0123456789';

describe('CustomerTokens', () => {
  const tokens = new CustomerTokens(SECRET);

  it('round-trips a token and binds it to the password', () => {
    const { token } = tokens.issue('sub-1', 'hunter22');
    expect(tokens.verify(token)).toMatchObject({ sub: 'sub-1', pw: tokens.fingerprint('hunter22') });
    expect(tokens.fingerprint('hunter22')).not.toBe(tokens.fingerprint('hunter23'));
  });

  it('refuses a token that is tampered with, from another key, malformed, or expired', () => {
    const { token } = tokens.issue('sub-1', 'pw');
    const [body, sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ sub: 'sub-2', pw: 'x', exp: 9_999_999_999 })).toString('base64url');
    expect(tokens.verify(`${forged}.${sig}`)).toBeNull();
    expect(tokens.verify(`${body}.${sig.slice(0, -2)}AA`)).toBeNull();
    expect(new CustomerTokens('another-secret-another-secret-0123456789').verify(token)).toBeNull();
    for (const bad of ['', 'abc', 'a.b.c', `${body}.`, `.${sig}`]) expect(tokens.verify(bad)).toBeNull();
    const later = new Date(Date.now() + (CUSTOMER_TOKEN_TTL_SECONDS + 5) * 1000);
    expect(tokens.verify(token, later)).toBeNull();
  });
});
