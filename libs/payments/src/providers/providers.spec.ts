import { describe, expect, it } from 'vitest';
import { GenericHmacProvider, ProviderParseError, signGenericHmac } from './index.js';

const NOW = new Date('2026-11-27T10:00:00Z');
const SECRET = 'a-shared-secret';
const REF = '0f8fad5b-d9cb-469f-a165-70867728950e';
const body = (o: Record<string, unknown> = {}) =>
  Buffer.from(
    JSON.stringify({ eventId: 'evt_1', type: 'payment.succeeded', reference: REF, providerRef: 'P-77', amount: '1500.50', currency: 'sdg', createdAt: NOW.toISOString(), ...o }),
  );
const provider = new GenericHmacProvider(() => NOW);
const check = (raw: Buffer, sig: string | undefined, secret = SECRET) => provider.verify({ headers: { 'x-signature': sig }, rawBody: raw, secret });

describe('generic HMAC provider', () => {
  it('accepts a body signed with the shared secret', () => {
    const raw = body();
    expect(check(raw, signGenericHmac(raw, SECRET))).toBe(true);
  });
  it('rejects a missing, wrong or truncated signature, a wrong secret and an edited body', () => {
    const raw = body();
    const sig = signGenericHmac(raw, SECRET);
    expect(check(raw, undefined)).toBe(false);
    expect(check(raw, 'sha256=00')).toBe(false);
    expect(check(raw, sig.slice(0, -2))).toBe(false);
    expect(check(raw, sig, 'other-secret')).toBe(false);
    expect(check(body({ amount: '1.00' }), sig)).toBe(false);
  });
  it('rejects a correctly signed callback that is older than five minutes (replay)', () => {
    const old = body({ createdAt: new Date(NOW.getTime() - 6 * 60_000).toISOString() });
    expect(check(old, signGenericHmac(old, SECRET))).toBe(false);
    const fresh = body({ createdAt: new Date(NOW.getTime() - 4 * 60_000).toISOString() });
    expect(check(fresh, signGenericHmac(fresh, SECRET))).toBe(true);
  });
  it('reads the event, with the amount in exact minor units', () => {
    expect(provider.parse(body())).toEqual({ eventId: 'evt_1', kind: 'paid', reference: REF, providerRef: 'P-77', amountMinor: 150050, currency: 'SDG' });
    expect(provider.parse(body({ amount: '1500' })).amountMinor).toBe(150000);
    expect(provider.parse(body({ amount: '0.1' })).amountMinor).toBe(10);
    expect(provider.parse(body({ type: 'payment.failed' })).kind).toBe('failed');
    expect(provider.parse(body({ type: 'something.else' })).kind).toBe('ignored');
  });
  it('refuses a body that is not a payment event', () => {
    expect(() => provider.parse(Buffer.from('nope'))).toThrow(ProviderParseError);
    expect(() => provider.parse(body({ amount: '-5' }))).toThrow(ProviderParseError);
    expect(() => provider.parse(body({ reference: 'not-a-uuid' }))).toThrow(ProviderParseError);
  });
});
