/** Which gateway sends the messages. */
export type ProviderName = 'webhook' | 'twilio';
export type TemplateKind = 'expirySoon' | 'expired' | 'debtSuspended';
export const TEMPLATE_KINDS: TemplateKind[] = ['expirySoon', 'expired', 'debtSuspended'];

/** What a provider has chosen for messaging its customers. Secrets are stored encrypted (`*Enc`). */
export interface ReminderSettings {
  /** The master switch: nothing is queued or sent while it is off. */
  enabled: boolean;
  provider: ProviderName | null;
  /** Country code added to numbers written the local way (0912345678). Digits only. */
  countryCode: string;
  webhook: { url: string | null; secretEnc: string | null };
  twilio: { accountSid: string | null; from: string | null; channel: 'sms' | 'whatsapp'; authTokenEnc: string | null };
  triggers: {
    expirySoon: { enabled: boolean; daysBefore: number };
    expired: { enabled: boolean };
    debtSuspended: { enabled: boolean };
  };
  /** Per-kind text replacing the default. See TEMPLATE_PLACEHOLDERS. */
  templates: Partial<Record<TemplateKind, string>>;
  /** The text that delivers a card; null is the default. See CARD_PLACEHOLDERS. */
  cardTemplate: string | null;
}

export const DEFAULT_REMINDERS: ReminderSettings = {
  enabled: false,
  provider: null,
  countryCode: '249',
  webhook: { url: null, secretEnc: null },
  twilio: { accountSid: null, from: null, channel: 'sms', authTokenEnc: null },
  triggers: { expirySoon: { enabled: true, daysBefore: 3 }, expired: { enabled: true }, debtSuspended: { enabled: true } },
  templates: {},
  cardTemplate: null,
};

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const flag = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : d);

/** Reads the reminder settings out of a tenant's JSON; anything malformed falls back to the default. */
export function readReminders(settings: unknown): ReminderSettings {
  const raw = obj(obj(settings).reminders);
  const d = DEFAULT_REMINDERS;
  const webhook = obj(raw.webhook);
  const twilio = obj(raw.twilio);
  const triggers = obj(raw.triggers);
  const soon = obj(triggers.expirySoon);
  const days = soon.daysBefore;
  const templates: ReminderSettings['templates'] = {};
  for (const k of TEMPLATE_KINDS) {
    const t = obj(raw.templates)[k];
    if (typeof t === 'string' && t.trim().length > 0) templates[k] = t;
  }
  return {
    enabled: flag(raw.enabled, d.enabled),
    provider: raw.provider === 'webhook' || raw.provider === 'twilio' ? raw.provider : null,
    countryCode: typeof raw.countryCode === 'string' && /^\d{1,4}$/.test(raw.countryCode) ? raw.countryCode : d.countryCode,
    webhook: { url: str(webhook.url), secretEnc: str(webhook.secretEnc) },
    twilio: { accountSid: str(twilio.accountSid), from: str(twilio.from), channel: twilio.channel === 'whatsapp' ? 'whatsapp' : 'sms', authTokenEnc: str(twilio.authTokenEnc) },
    triggers: {
      expirySoon: { enabled: flag(soon.enabled, true), daysBefore: typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= 30 ? days : 3 },
      expired: { enabled: flag(obj(triggers.expired).enabled, true) },
      debtSuspended: { enabled: flag(obj(triggers.debtSuspended).enabled, true) },
    },
    templates,
    cardTemplate: typeof raw.cardTemplate === 'string' && raw.cardTemplate.trim().length > 0 ? raw.cardTemplate : null,
  };
}

/** Whether the chosen provider has everything it needs to send. */
export function providerReady(s: ReminderSettings): boolean {
  if (s.provider === 'webhook') return !!s.webhook.url;
  if (s.provider === 'twilio') return !!(s.twilio.accountSid && s.twilio.from && s.twilio.authTokenEnc);
  return false;
}
