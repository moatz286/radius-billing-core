import { GenericHmacProvider } from './generic-hmac.js';
import type { PaymentProviderAdapter } from './provider.js';

export * from './generic-hmac.js';
export * from './provider.js';

/** Every provider a tenant can switch on. Add an adapter here to support a new one. */
export function defaultProviders(): Map<string, PaymentProviderAdapter> {
  return new Map<string, PaymentProviderAdapter>([[new GenericHmacProvider().id, new GenericHmacProvider()]]);
}
