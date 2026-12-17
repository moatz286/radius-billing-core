import { describe, expect, it, vi } from 'vitest';
import { SecretBox } from '@app/crypto';
import { createProvider, twilioProvider, webhookProvider } from './providers.js';
import { normalisePhone } from './phone.js';
import { DEFAULT_REMINDERS, providerReady, readReminders } from './settings.js';
import { khartoumDay, renderTemplate } from './templates.js';
import { notifyTelegram, readTelegram, sendTelegram, telegramReady } from './telegram.js';

describe('normalisePhone', () => {
  it('turns the usual ways of writing a number into +<country><digits>', () => {
    expect(normalisePhone('0912345678', '249')).toBe('+249912345678');
    expect(normalisePhone('+249 91 234 5678', '249')).toBe('+249912345678');
    expect(normalisePhone('00249-912-345-678', '249')).toBe('+249912345678');
    expect(normalisePhone('249912345678', '249')).toBe('+249912345678');
  });
  it('refuses what cannot be a number', () => {
    for (const bad of ['', '12', 'abc', '+0123456789', '0912', null, undefined]) expect(normalisePhone(bad as string, '249')).toBeNull();
  });
});

describe('templates', () => {
  it('fills the placeholders it knows and leaves the others as written', () => {
    const v = { name: 'Ali', username: 'ali1', plan: 'Home', expiry: '2026-12-10', days: 3, balance: '15.00' };
    expect(renderTemplate('{name} ({plan}) ends {expiry}; {oops}', v)).toBe('Ali (Home) ends 2026-12-10; {oops}');
  });
  it('shows the Khartoum day, not the UTC one', () => {
    expect(khartoumDay(new Date('2026-12-09T22:30:00Z'))).toBe('2026-12-10');
  });
});

describe('settings', () => {
  it('falls back to the defaults for anything malformed', () => {
    expect(readReminders(null)).toEqual(DEFAULT_REMINDERS);
    const s = readReminders({ reminders: { enabled: 'yes', provider: 'carrier-pigeon', countryCode: '+1', triggers: { expirySoon: { daysBefore: 99 } }, templates: { expired: '  ', expirySoon: 'x' } } });
    expect(s).toMatchObject({ enabled: false, provider: null, countryCode: '249', triggers: { expirySoon: { daysBefore: 3 } }, templates: { expirySoon: 'x' } });
  });
  it('is ready only with what the chosen gateway needs', () => {
    expect(providerReady(readReminders({ reminders: { provider: 'webhook' } }))).toBe(false);
    expect(providerReady(readReminders({ reminders: { provider: 'webhook', webhook: { url: 'https://x.test/s' } } }))).toBe(true);
    expect(providerReady(readReminders({ reminders: { provider: 'twilio', twilio: { accountSid: 'AC1', from: '+1555' } } }))).toBe(false);
  });
});

describe('providers', () => {
  const msg = { to: '+249912345678', text: 'hello', reference: 'ref-1', kind: 'TEST' };
  const reply = (status: number, body: string) => vi.fn(async () => new Response(body, { status }));

  it('webhook: posts JSON with the bearer secret and reads the id', async () => {
    const f = reply(200, '{"id":"abc"}');
    const out = await webhookProvider('https://gw.test/send', 's3cret', f as never).send(msg);
    expect(out).toEqual({ ref: 'abc' });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://gw.test/send');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer s3cret');
    expect(JSON.parse(init.body as string)).toEqual({ to: '+249912345678', text: 'hello', reference: 'ref-1', kind: 'TEST' });
  });
  it('webhook: a refusal becomes a short error that never contains the secret', async () => {
    await expect(webhookProvider('https://gw.test/send', 's3cret', reply(500, 'boom') as never).send(msg)).rejects.toThrow('The gateway answered 500: boom');
  });
  it('twilio: form body, basic auth, and WhatsApp prefixes both numbers', async () => {
    const f = reply(201, '{"sid":"SM1"}');
    const out = await twilioProvider({ accountSid: 'AC1', authToken: 'tok', from: '+15550001', channel: 'whatsapp' }, f as never).send(msg);
    expect(out).toEqual({ ref: 'SM1' });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json');
    const body = new URLSearchParams(init.body as string);
    expect(body.get('To')).toBe('whatsapp:+249912345678');
    expect(body.get('From')).toBe('whatsapp:+15550001');
    expect((init.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from('AC1:tok').toString('base64')}`);
  });
  it('twilio: reports the gateway\'s own message', async () => {
    await expect(twilioProvider({ accountSid: 'AC1', authToken: 't', from: '+1', channel: 'sms' }, reply(400, '{"message":"Invalid To number"}') as never).send(msg)).rejects.toThrow('Twilio answered 400: Invalid To number');
  });
  it('decrypts the stored secret, and says so when it cannot', async () => {
    const box = new SecretBox(Buffer.alloc(32, 7).toString('base64'));
    const s = readReminders({ reminders: { provider: 'webhook', webhook: { url: 'https://gw.test/s', secretEnc: box.encrypt('hush') } } });
    const f = reply(200, '{}');
    await createProvider(s, box, f as never).send(msg);
    expect(((f.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>).authorization).toBe('Bearer hush');
    expect(() => createProvider(s, null)).toThrow('encryption key is not configured');
    expect(() => createProvider(s, new SecretBox(Buffer.alloc(32, 1).toString('base64')))).toThrow('enter it again');
  });
});

describe('telegram', () => {
  const box = new SecretBox(Buffer.alloc(32, 7).toString('base64'));
  const token = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0';
  const tenantWith = (telegram: unknown) => ({ tenant: { findUnique: vi.fn(async () => ({ settings: { telegram } })) } }) as never;
  const ready = { enabled: true, botTokenEnc: box.encrypt(token), chatId: '-1001234567', events: { ticket: true, receipt: false } };

  it('reads settings defensively', () => {
    expect(readTelegram(null)).toMatchObject({ enabled: false, botTokenEnc: null, chatId: null, events: { ticket: true, receipt: true } });
    expect(readTelegram({ telegram: { chatId: 'not a chat', enabled: 'yes' } })).toMatchObject({ enabled: false, chatId: null });
    expect(telegramReady(readTelegram({ telegram: ready }))).toBe(true);
  });

  it('posts to the Bot API at its fixed address', async () => {
    const f = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
    await sendTelegram(token, '-1001234567', 'hello', f as never);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`);
    expect(JSON.parse(init.body as string)).toMatchObject({ chat_id: '-1001234567', text: 'hello' });
  });

  it('a refusal gives Telegram\'s reason and never the token', async () => {
    const f = vi.fn(async () => new Response('{"ok":false,"description":"Bad Request: chat not found"}', { status: 400 }));
    await expect(sendTelegram(token, '1', 'x', f as never)).rejects.toThrow('Telegram answered 400: Bad Request: chat not found');
    const down = vi.fn(async () => { throw new Error(`connect failed for bot${token}`); });
    await expect(sendTelegram(token, '1', 'x', down as never)).rejects.toThrow(/\*\*\*/);
    await sendTelegram(token, '1', 'x', down as never).catch((e: Error) => expect(e.message).not.toContain(token));
  });

  it('notifies only when switched on, ready and the event is chosen, and never throws', async () => {
    const f = vi.fn(async () => new Response('{}', { status: 200 }));
    expect(await notifyTelegram(tenantWith(ready), 't1', 'ticket', 'new', { box, fetchImpl: f as never })).toBe(true);
    expect(await notifyTelegram(tenantWith(ready), 't1', 'receipt', 'new', { box, fetchImpl: f as never })).toBe(false);
    expect(await notifyTelegram(tenantWith({ ...ready, enabled: false }), 't1', 'ticket', 'new', { box, fetchImpl: f as never })).toBe(false);
    expect(f).toHaveBeenCalledTimes(1);
    const broken = vi.fn(async () => new Response('no', { status: 500 }));
    expect(await notifyTelegram(tenantWith(ready), 't1', 'ticket', 'new', { box, fetchImpl: broken as never })).toBe(false);
    expect(await notifyTelegram(tenantWith(ready), 't1', 'ticket', 'new', { box: null, fetchImpl: f as never })).toBe(false);
  });
});
