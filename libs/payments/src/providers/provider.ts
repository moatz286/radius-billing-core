/**
 * What an online payment provider has to supply. The billing core knows nothing else about a
 * provider: a new one is one adapter that can check a callback's signature and read it into a
 * ProviderEvent, plus an entry in the registry. No provider is chosen yet; `generic-hmac` is the
 * shape any signing aggregator can be mapped to.
 */
export interface ProviderEvent {
  /** Unique per provider. A retry of the same callback carries the same id, which makes retries safe. */
  eventId: string;
  /** paid: money arrived. failed: the attempt failed (the customer may try again). ignored: nothing to do. */
  kind: 'paid' | 'failed' | 'ignored';
  /** Our payment reference id (the UUID the customer was sent to pay). */
  reference: string;
  /** The provider's id for the payment. */
  providerRef: string;
  /** Minor units (1500.00 SDG = 150000). */
  amountMinor: number;
  currency: string;
}

export interface CallbackInput {
  /** Header names are lower-case. */
  headers: Record<string, string | undefined>;
  /** The body exactly as received: the signature is over these bytes, not over parsed JSON. */
  rawBody: Buffer;
  /** The tenant's shared secret for this provider. */
  secret: string;
}

export interface PaymentProviderAdapter {
  readonly id: string;
  /** True only for a genuine callback. Must compare in constant time. */
  verify(input: CallbackInput): boolean;
  /** Reads a verified body. Throws ProviderParseError when it is not what this provider sends. */
  parse(rawBody: Buffer): ProviderEvent;
}

export class ProviderParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderParseError';
  }
}
