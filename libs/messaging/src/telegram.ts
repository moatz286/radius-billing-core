import type { SecretBox } from '@app/crypto';
import type { PrismaClient } from '@app/database';
import { describeError, type Fetch } from './providers.js';

/** What a provider's staff are told about on Telegram. */
export type TelegramEvent = 'ticket' | 'receipt';
export const TELEGRAM_EVENTS: TelegramEvent[] = ['ticket', 'receipt'];

export interface TelegramSettings {
  enabled: boolean;
  /** The bot's token, encrypted. */
  botTokenEnc: string | null;
  /** A chat, group or channel the bot can write to: a number, or @channelname. */
  chatId: string | null;
  events: Record<TelegramEvent, boolean>;
}

export const DEFAULT_TELEGRAM: TelegramSettings = { enabled: false, botTokenEnc: null, chatId: null, events: { ticket: true, receipt: true } };
export const CHAT_ID = /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/;

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

export function readTelegram(settings: unknown): TelegramSettings {
  const raw = obj(obj(settings).telegram);
  const events = obj(raw.events);
  const chatId = str(raw.chatId);
  return {
    enabled: raw.enabled === true,
    botTokenEnc: str(raw.botTokenEnc),
    chatId: chatId && CHAT_ID.test(chatId) ? chatId : null,
    events: { ticket: typeof events.ticket === 'boolean' ? events.ticket : true, receipt: typeof events.receipt === 'boolean' ? events.receipt : true },
  };
}

export const telegramReady = (s: TelegramSettings): boolean => !!(s.botTokenEnc && s.chatId);

/** Sends one message through the Bot API. The address is fixed, so a provider cannot aim this server elsewhere; the token never appears in an error. */
export async function sendTelegram(token: string, chatId: string, text: string, fetchImpl: Fetch = fetch): Promise<void> {
  let res: Response;
  try {
    res = await fetchImpl(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(8_000),
      redirect: 'error',
    });
  } catch (e) {
    throw new Error(describeError(e).replaceAll(token, '***'));
  }
  if (res.ok) return;
  let why = '';
  try {
    why = (JSON.parse(await res.text()) as { description?: string }).description ?? '';
  } catch {
    /* not JSON */
  }
  throw new Error(`Telegram answered ${res.status}${why ? `: ${why.slice(0, 200)}` : ''}`);
}

/** Opens the stored token. Throws a readable reason when it cannot be opened. */
export function openToken(s: TelegramSettings, box: SecretBox | null): string {
  if (!s.botTokenEnc) throw new Error('No bot token is set');
  if (!box) throw new Error('The encryption key is not configured on this server, so the stored bot token cannot be read');
  try {
    return box.decrypt(s.botTokenEnc);
  } catch {
    throw new Error('The stored bot token cannot be read (the encryption key changed?): enter it again');
  }
}

/**
 * Tells a provider's Telegram chat about something, if they switched that on. It never throws and never waits for long: a
 * failing Telegram must not break the ticket or the payment that triggered it.
 */
export async function notifyTelegram(db: PrismaClient, tenantId: string, event: TelegramEvent, text: string, o: { box: SecretBox | null; fetchImpl?: Fetch }): Promise<boolean> {
  try {
    const tenant = await db.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } });
    const s = readTelegram(tenant?.settings);
    if (!s.enabled || !telegramReady(s) || !s.events[event]) return false;
    await sendTelegram(openToken(s, o.box), s.chatId!, text, o.fetchImpl);
    return true;
  } catch {
    return false;
  }
}
