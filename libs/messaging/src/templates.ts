import type { ReminderSettings, TemplateKind } from './settings.js';

export const TEMPLATE_PLACEHOLDERS = ['name', 'username', 'plan', 'expiry', 'days', 'balance'] as const;

export const DEFAULT_TEMPLATES: Record<TemplateKind, string> = {
  expirySoon: 'عزيزي {name}، ينتهي اشتراكك ({plan}) بتاريخ {expiry}. جدّد قبل الانتهاء لتفادي انقطاع الخدمة.',
  expired: 'عزيزي {name}، انتهى اشتراكك ({plan}) بتاريخ {expiry}. للتجديد تواصل مع مزوّد الخدمة.',
  debtSuspended: 'عزيزي {name}، تم إيقاف خدمتك بسبب رصيد مستحق قدره {balance}. سدّد المبلغ لإعادة التفعيل.',
};

export interface TemplateValues {
  name: string;
  username: string;
  plan: string;
  /** The end of the period, as a Khartoum calendar day. */
  expiry: string;
  days: number;
  /** What is owed, as a positive amount with two decimals. */
  balance: string;
}

/** Fills {placeholders}; a placeholder that is not known is left as written so the mistake is visible. */
export function renderTemplate(template: string, values: TemplateValues): string {
  return template.replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? String(values[key as keyof TemplateValues]) : whole));
}

export function templateFor(settings: ReminderSettings, kind: TemplateKind): string {
  return settings.templates[kind] ?? DEFAULT_TEMPLATES[kind];
}

/** A day in Khartoum (UTC+2, no daylight saving), as YYYY-MM-DD. */
export function khartoumDay(d: Date): string {
  return new Date(d.getTime() + 2 * 3_600_000).toISOString().slice(0, 10);
}

export const CARD_PLACEHOLDERS = ['plan', 'code', 'provider'] as const;
export const DEFAULT_CARD_TEMPLATE = 'بطاقة الإنترنت ({plan})\nكود الدخول: {code}\n{provider}';

/** One card's text; several cards for one customer are joined by a blank line. */
export function renderCard(template: string | null, v: { plan: string; code: string; provider: string }): string {
  return (template ?? DEFAULT_CARD_TEMPLATE).replace(/\{(\w+)\}/g, (whole, key: string) => (key in v ? v[key as keyof typeof v] : whole)).trim();
}
