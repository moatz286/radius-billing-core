import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { ProviderParseError, type CallbackInput, type PaymentProviderAdapter, type ProviderEvent } from './provider.js';

/**
 * The reference adapter, and the contract to map a real provider onto.
 *
 * Request: POST with a JSON body and the header `x-signature: sha256=<hex>`, where the hex is
 * HMAC-SHA256 of the raw body keyed with the shared secret. Body:
 *   { "eventId": "evt_1", "type": "payment.succeeded" | "payment.failed",
 *     "reference": "<our payment reference id>", "providerRef": "<their id>",
 *     "amount": "1500.00", "currency": "SDG", "createdAt": "<ISO time>" }
 * The timestamp must be within five minutes of now, so a captured callback cannot be replayed later.
 */
const bodySchema = z.object({
  eventId: z.string().trim().min(1).max(120),
  type: z.string().trim().min(1).max(60),
  reference: z.uuid(),
  providerRef: z.string().trim().min(1).max(120),
  amount: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/),
  currency: z.string().trim().length(3).toUpperCase(),
  createdAt: z.iso.datetime(),
});

/** "1500.5" -> 150050, with no floating point. The schema has already limited it to two decimals. */
function toMinor(amount: string): number {
  const [whole, frac = ''] = amount.split('.');
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'));
}

export const GENERIC_HMAC_TOLERANCE_MS = 5 * 60_000;

export function signGenericHmac(rawBody: Buffer | string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

export class GenericHmacProvider implements PaymentProviderAdapter {
  readonly id = 'generic-hmac';

  constructor(private readonly clock: () => Date = () => new Date()) {}

  verify({ headers, rawBody, secret }: CallbackInput): boolean {
    const got = headers['x-signature'];
    if (!got) return false;
    const want = signGenericHmac(rawBody, secret);
    const a = Buffer.from(got);
    const b = Buffer.from(want);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
    // Signed, so the timestamp can be trusted: refuse a replay of an old callback.
    try {
      const { createdAt } = bodySchema.pick({ createdAt: true }).parse(JSON.parse(rawBody.toString('utf8')));
      return Math.abs(this.clock().getTime() - new Date(createdAt).getTime()) <= GENERIC_HMAC_TOLERANCE_MS;
    } catch {
      return false;
    }
  }

  parse(rawBody: Buffer): ProviderEvent {
    let json: unknown;
    try {
      json = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new ProviderParseError('The body is not JSON.');
    }
    const r = bodySchema.safeParse(json);
    if (!r.success) throw new ProviderParseError('The body is not a payment event.');
    const b = r.data;
    return {
      eventId: b.eventId,
      kind: b.type === 'payment.succeeded' ? 'paid' : b.type === 'payment.failed' ? 'failed' : 'ignored',
      reference: b.reference,
      providerRef: b.providerRef,
      amountMinor: toMinor(b.amount),
      currency: b.currency,
    };
  }
}
