import type { SecretBox } from '@app/crypto';
import type { ReminderSettings } from './settings.js';

export interface OutgoingMessage {
  to: string;
  text: string;
  /** Our id for the message (the log row), so a gateway can match its own records. */
  reference: string;
  kind: string;
}

export interface MessageProvider {
  readonly name: string;
  /** Resolves with the gateway's id for the message, if it gives one; throws with a readable reason when it was not accepted. */
  send(message: OutgoingMessage): Promise<{ ref?: string }>;
}

export type Fetch = typeof fetch;
const TIMEOUT_MS = 8_000;

/** A network failure's reason: undici only says "fetch failed" and keeps the useful part in `cause`. */
export function describeError(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = (e as { cause?: { code?: string; message?: string } }).cause;
  const why = cause?.code ?? cause?.message;
  return why ? `${e.message}: ${why}` : e.message;
}

/** What went wrong, short enough to store and safe to show (never the request, so never a secret). */
function failure(what: string, res: Response, body: string): Error {
  return new Error(`${what} answered ${res.status}${body ? `: ${body.replace(/\s+/g, ' ').slice(0, 200)}` : ''}`);
}

/** Any HTTP gateway: POSTs {to, text, reference, kind} as JSON, with the secret as a bearer token when one is set. */
export function webhookProvider(url: string, secret: string | null, fetchImpl: Fetch = fetch): MessageProvider {
  return {
    name: 'webhook',
    async send(m) {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(secret ? { authorization: `Bearer ${secret}` } : {}) },
        body: JSON.stringify({ to: m.to, text: m.text, reference: m.reference, kind: m.kind }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'error',
      });
      const text = await res.text();
      if (!res.ok) throw failure('The gateway', res, text);
      try {
        const id = (JSON.parse(text) as { id?: unknown }).id;
        return typeof id === 'string' || typeof id === 'number' ? { ref: String(id) } : {};
      } catch {
        return {};
      }
    },
  };
}

/** Twilio's Messages API, as SMS or as WhatsApp. */
export function twilioProvider(o: { accountSid: string; authToken: string; from: string; channel: 'sms' | 'whatsapp' }, fetchImpl: Fetch = fetch): MessageProvider {
  const wrap = (n: string) => (o.channel === 'whatsapp' ? `whatsapp:${n}` : n);
  return {
    name: 'twilio',
    async send(m) {
      const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(o.accountSid)}/Messages.json`, {
        method: 'POST',
        headers: { authorization: `Basic ${Buffer.from(`${o.accountSid}:${o.authToken}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ To: wrap(m.to), From: wrap(o.from), Body: m.text }).toString(),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'error',
      });
      const text = await res.text();
      if (!res.ok) {
        let message = text;
        try {
          message = (JSON.parse(text) as { message?: string }).message ?? text;
        } catch {
          /* keep the raw text */
        }
        throw failure('Twilio', res, message);
      }
      try {
        const sid = (JSON.parse(text) as { sid?: unknown }).sid;
        return typeof sid === 'string' ? { ref: sid } : {};
      } catch {
        return {};
      }
    },
  };
}

/** The provider a tenant chose, with its stored secret decrypted. Throws a readable reason when it cannot be built. */
export function createProvider(s: ReminderSettings, box: SecretBox | null, fetchImpl: Fetch = fetch): MessageProvider {
  const open = (enc: string | null): string | null => {
    if (!enc) return null;
    if (!box) throw new Error('The encryption key is not configured on this server, so the stored gateway secret cannot be read');
    try {
      return box.decrypt(enc);
    } catch {
      throw new Error('The stored gateway secret cannot be read (the encryption key changed?): enter it again');
    }
  };
  if (s.provider === 'webhook' && s.webhook.url) return webhookProvider(s.webhook.url, open(s.webhook.secretEnc), fetchImpl);
  if (s.provider === 'twilio' && s.twilio.accountSid && s.twilio.from && s.twilio.authTokenEnc) {
    return twilioProvider({ accountSid: s.twilio.accountSid, authToken: open(s.twilio.authTokenEnc)!, from: s.twilio.from, channel: s.twilio.channel }, fetchImpl);
  }
  throw new Error('No message gateway is set up');
}
