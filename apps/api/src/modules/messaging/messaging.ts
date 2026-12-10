import { BadRequestException, Body, Controller, Get, HttpCode, Injectable, NotFoundException, Param, Patch, Post, Query, ServiceUnavailableException } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { isIP } from 'node:net';
import { z } from 'zod';
import { CryptoService, SecretBox } from '@app/crypto';
import { DatabaseService, type Prisma } from '@app/database';
import { CHAT_ID, TELEGRAM_EVENTS, openToken, readTelegram, sendTelegram, telegramReady, type TelegramSettings } from '@app/messaging';
import { CARD_PLACEHOLDERS, DEFAULT_CARD_TEMPLATE, DEFAULT_TEMPLATES, TEMPLATE_KINDS, TEMPLATE_PLACEHOLDERS, deliverNow, normalisePhone, providerReady, readReminders, renderCard, sendTestMessage, type ReminderSettings } from '@app/messaging';
import { resellerScope, tenantScope, tenantWhere } from '../../common/tenancy/tenant-scope.js';
import { Staff } from '../../common/staff.decorator.js';
import { Owner } from '../../common/owner.decorator.js';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import { AccessPolicy } from '../../common/access.policy.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';

/** A gateway address must be a public https one: this server will POST customers' names and numbers to it. */
export function checkGatewayUrl(raw: string, allowInsecure = process.env.NODE_ENV === 'test'): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'Not a valid address';
  }
  if (u.protocol !== 'https:' && !(allowInsecure && u.protocol === 'http:')) return 'The gateway address must start with https://';
  if (allowInsecure) return null;
  if (u.protocol !== 'https:') return 'The gateway address must start with https://';
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return 'The gateway address must be a public address';
  const v = isIP(host);
  if (v === 4) {
    const [a, b] = host.split('.').map(Number) as [number, number];
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return 'The gateway address must be a public address';
  }
  if (v === 6 && (host === '::1' || host === '::' || /^f[cd]/.test(host) || host.startsWith('fe80'))) return 'The gateway address must be a public address';
  return null;
}

const tenantQuery = z.object({ tenantId: z.uuid().optional() });
const text = (max: number) => z.string().trim().min(1).max(max);

export const patchRemindersSchema = z
  .object({
    tenantId: z.uuid().optional(),
    enabled: z.boolean(),
    provider: z.enum(['webhook', 'twilio']).nullable(),
    countryCode: z.string().regex(/^\d{1,4}$/, 'Digits only, without +'),
    webhook: z
      .object({
        url: z.string().trim().max(500).refine((v) => checkGatewayUrl(v) === null, { message: 'Must be a public https address' }).nullable(),
        /** Sent as a bearer token. null removes it. */
        secret: z.string().min(1).max(500).nullable(),
      })
      .partial(),
    twilio: z.object({ accountSid: text(100).nullable(), from: text(40).nullable(), channel: z.enum(['sms', 'whatsapp']), authToken: z.string().min(1).max(200).nullable() }).partial(),
    triggers: z
      .object({
        expirySoon: z.object({ enabled: z.boolean(), daysBefore: z.number().int().min(1).max(30) }).partial(),
        expired: z.object({ enabled: z.boolean() }).partial(),
        debtSuspended: z.object({ enabled: z.boolean() }).partial(),
      })
      .partial(),
    /** A text replaces the default; null goes back to the default. */
    templates: z.object({ expirySoon: text(500).nullable(), expired: text(500).nullable(), debtSuspended: text(500).nullable() }).partial(),
    /** The text that delivers a card; null goes back to the default. */
    cardTemplate: text(500).nullable(),
  })
  .partial()
  .refine((v) => Object.keys(v).filter((k) => k !== 'tenantId').length > 0, 'Nothing to update');
export type PatchReminders = z.infer<typeof patchRemindersSchema>;

export const testSchema = z.object({ tenantId: z.uuid().optional(), phone: text(40), text: text(500).default('Test message from your billing system') });

export const sendCardsSchema = z.object({
  tenantId: z.uuid().optional(),
  /** Cards for one customer go out in one message. */
  codes: z.array(z.string().trim().min(1).max(64)).min(1).max(20).refine((c) => new Set(c).size === c.length, 'A card is listed twice'),
  phone: text(40),
});
export type SendCards = z.infer<typeof sendCardsSchema>;

export const listMessagesSchema = z.object({
  tenantId: z.uuid().optional(),
  status: z.enum(['PENDING', 'SENDING', 'SENT', 'FAILED', 'SKIPPED']).optional(),
  kind: z.enum(['EXPIRY_SOON', 'EXPIRED', 'DEBT_SUSPENDED', 'TEST', 'CARD']).optional(),
  subscriberId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.uuid().optional(),
});

/** What a client may see: the secrets are never returned, only whether they are set. */
function present(s: ReminderSettings) {
  return {
    enabled: s.enabled,
    provider: s.provider,
    ready: providerReady(s),
    countryCode: s.countryCode,
    webhook: { url: s.webhook.url, secretSet: !!s.webhook.secretEnc },
    twilio: { accountSid: s.twilio.accountSid, from: s.twilio.from, channel: s.twilio.channel, authTokenSet: !!s.twilio.authTokenEnc },
    triggers: s.triggers,
    templates: s.templates,
    defaultTemplates: DEFAULT_TEMPLATES,
    placeholders: TEMPLATE_PLACEHOLDERS,
    cardTemplate: s.cardTemplate,
    defaultCardTemplate: DEFAULT_CARD_TEMPLATE,
    cardPlaceholders: CARD_PLACEHOLDERS,
  };
}

/** A card's code is a login: the log shows it hidden but for its last three characters. */
function maskCodes(body: string, codes: string[]): string {
  return codes.reduce((t, c) => t.split(c).join(`${'•'.repeat(Math.max(c.length - 3, 1))}${c.slice(-3)}`), body);
}

function presentMessage(m: { id: string; subscriberId: string | null; username: string | null; phone: string | null; kind: string; status: string; body: string; provider: string | null; error: string | null; attempts: number; nextAttemptAt: Date; createdAt: Date; sentAt: Date | null }) {
  const codes = m.kind === 'CARD' ? (m.username?.split(',') ?? []) : [];
  const hide = (t: string) => (codes.length ? maskCodes(t, codes) : t);
  return { id: m.id, subscriberId: m.subscriberId, username: m.username ? hide(m.username) : null, phone: m.phone, kind: m.kind, status: m.status, body: hide(m.body), provider: m.provider, error: m.error, attempts: m.attempts, nextAttemptAt: m.status === 'PENDING' ? m.nextAttemptAt : null, createdAt: m.createdAt, sentAt: m.sentAt };
}

@Injectable()
export class MessagingService {
  constructor(
    private readonly db: DatabaseService,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
  ) {}

  private async settingsOf(tenantId: string): Promise<ReminderSettings> {
    return readReminders((await this.db.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { settings: true } })).settings);
  }

  async get(user: AuthUser, tenantId?: string) {
    return present(await this.settingsOf(tenantScope(user, tenantId)));
  }

  /** Changes only what is sent. Secrets are encrypted before they are stored and never come back out. */
  async patch(user: AuthUser, input: PatchReminders) {
    const id = tenantScope(user, input.tenantId);
    const cur = await this.settingsOf(id);
    const next: ReminderSettings = structuredClone(cur);
    if (input.enabled !== undefined) next.enabled = input.enabled;
    if (input.provider !== undefined) next.provider = input.provider;
    if (input.countryCode !== undefined) next.countryCode = input.countryCode;
    if (input.webhook) {
      if (input.webhook.url !== undefined) next.webhook.url = input.webhook.url;
      if (input.webhook.secret !== undefined) next.webhook.secretEnc = input.webhook.secret === null ? null : this.seal(input.webhook.secret);
    }
    if (input.twilio) {
      const t = input.twilio;
      if (t.accountSid !== undefined) next.twilio.accountSid = t.accountSid;
      if (t.from !== undefined) next.twilio.from = t.from;
      if (t.channel !== undefined) next.twilio.channel = t.channel;
      if (t.authToken !== undefined) next.twilio.authTokenEnc = t.authToken === null ? null : this.seal(t.authToken);
    }
    if (input.triggers) {
      const t = input.triggers;
      Object.assign(next.triggers.expirySoon, t.expirySoon);
      Object.assign(next.triggers.expired, t.expired);
      Object.assign(next.triggers.debtSuspended, t.debtSuspended);
    }
    if (input.templates) {
      for (const k of TEMPLATE_KINDS) {
        const v = input.templates[k];
        if (v === null) delete next.templates[k];
        else if (v !== undefined) next.templates[k] = v;
      }
    }
    if (input.cardTemplate !== undefined) next.cardTemplate = input.cardTemplate;
    if (next.enabled && !providerReady(next)) throw new BadRequestException('Set up the gateway before switching reminders on');
    await this.db.$transaction(async (tx) => {
      // One atomic write of just this key, so a concurrent change to another setting is not overwritten.
      await tx.$executeRaw`UPDATE "Tenant" SET settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{reminders}', ${JSON.stringify(next)}::jsonb) WHERE id = ${id}::uuid`;
      const changed = Object.keys(input).filter((k) => k !== 'tenantId');
      // The secrets themselves are left out of the record.
      await this.audit.record({ tenantId: id, actor: user.id, action: 'tenant.reminder-settings', entity: 'Tenant', entityId: id, meta: { changed, enabled: next.enabled, provider: next.provider } }, tx);
    });
    return present(next);
  }

  private seal(plain: string): string {
    if (!this.crypto.isConfigured) throw new ServiceUnavailableException('Storing gateway secrets is not configured on this server');
    return this.crypto.encrypt(plain);
  }

  /** Sends one message now so the gateway can be checked before switching reminders on. */
  async test(user: AuthUser, input: z.infer<typeof testSchema>) {
    const id = tenantScope(user, input.tenantId);
    const s = await this.settingsOf(id);
    if (!providerReady(s)) throw new BadRequestException('Set up the gateway first');
    if (!normalisePhone(input.phone, s.countryCode)) throw new BadRequestException('The phone number is not a valid number');
    const key = process.env.SECRET_ENCRYPTION_KEY;
    const row = await sendTestMessage(this.db, { tenantId: id, phone: input.phone, text: input.text, box: key ? new SecretBox(key) : null });
    await this.audit.record({ tenantId: id, actor: user.id, action: 'tenant.reminder-test', entity: 'MessageLog', entityId: row.id, meta: { status: row.status } });
    return presentMessage(row);
  }

  async list(user: AuthUser, q: z.infer<typeof listMessagesSchema>) {
    const tenantId = tenantScope(user, q.tenantId);
    const where: Prisma.MessageLogWhereInput = { tenantId, ...(q.status ? { status: q.status } : {}), ...(q.kind ? { kind: q.kind } : {}), ...(q.subscriberId ? { subscriberId: q.subscriberId } : {}) };
    const rows = await this.db.messageLog.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: q.limit + 1, ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}) });
    const page = rows.slice(0, q.limit);
    return { items: page.map(presentMessage), nextCursor: rows.length > q.limit ? page[page.length - 1]!.id : null };
  }

  /**
   * Texts one or more cards to a customer's phone through the provider's gateway. The seller sees only their own cards; a card that is
   * deleted, disabled, expired or used up is refused. The message is sent at once and, if the gateway fails, tried again by the worker.
   */
  async sendCards(user: AuthUser, input: SendCards) {
    const tenantId = tenantScope(user, input.tenantId);
    const s = await this.settingsOf(tenantId);
    if (!providerReady(s)) throw new BadRequestException('Set up the message gateway before sending cards');
    const to = normalisePhone(input.phone, s.countryCode);
    if (!to) throw new BadRequestException('The phone number is not a valid number');
    const where: Prisma.VoucherWhereInput = { ...tenantWhere(user, tenantId), username: { in: input.codes }, deletedAt: null };
    const reseller = resellerScope(user);
    if (reseller) where.resellerId = reseller;
    const vouchers = await this.db.voucher.findMany({ where, select: { username: true, status: true, planId: true } });
    const byCode = new Map(vouchers.map((v) => [v.username, v]));
    const missing = input.codes.filter((c) => !byCode.has(c));
    if (missing.length) throw new NotFoundException(`No such card: ${missing.join(', ')}`);
    const unusable = vouchers.filter((v) => v.status !== 'UNUSED' && v.status !== 'ACTIVE');
    if (unusable.length) throw new BadRequestException(`These cards can no longer be used: ${unusable.map((v) => v.username).join(', ')}`);
    const [plans, tenant] = await Promise.all([
      this.db.plan.findMany({ where: { id: { in: [...new Set(vouchers.map((v) => v.planId))] } }, select: { id: true, name: true } }),
      this.db.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { name: true } }),
    ]);
    const planName = new Map(plans.map((p) => [p.id, p.name]));
    const body = input.codes.map((code) => renderCard(s.cardTemplate, { plan: planName.get(byCode.get(code)!.planId) ?? '', code, provider: tenant.name })).join('\n\n');
    const row = await this.db.messageLog.create({ data: { tenantId, phone: to, kind: 'CARD', status: 'PENDING', body, username: input.codes.join(','), provider: s.provider } });
    await this.audit.record({ tenantId, actor: user.id, action: 'voucher.send', entity: 'MessageLog', entityId: row.id, meta: { codes: input.codes, phoneEnd: to.slice(-3) } });
    const key = process.env.SECRET_ENCRYPTION_KEY;
    await deliverNow(this.db, row.id, { box: key ? new SecretBox(key) : null });
    const done = await this.db.messageLog.findUniqueOrThrow({ where: { id: row.id } });
    return presentMessage(done);
  }

  async getTelegram(user: AuthUser, tenantId?: string) {
    return presentTelegram(readTelegram((await this.db.tenant.findUniqueOrThrow({ where: { id: tenantScope(user, tenantId) }, select: { settings: true } })).settings));
  }

  async patchTelegram(user: AuthUser, input: PatchTelegram) {
    const id = tenantScope(user, input.tenantId);
    const next = structuredClone(readTelegram((await this.db.tenant.findUniqueOrThrow({ where: { id }, select: { settings: true } })).settings));
    if (input.enabled !== undefined) next.enabled = input.enabled;
    if (input.chatId !== undefined) next.chatId = input.chatId;
    if (input.botToken !== undefined) next.botTokenEnc = input.botToken === null ? null : this.seal(input.botToken);
    if (input.events) Object.assign(next.events, input.events);
    if (next.enabled && !telegramReady(next)) throw new BadRequestException('Set the bot token and the chat before switching Telegram on');
    await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE "Tenant" SET settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{telegram}', ${JSON.stringify(next)}::jsonb) WHERE id = ${id}::uuid`;
      await this.audit.record({ tenantId: id, actor: user.id, action: 'tenant.telegram-settings', entity: 'Tenant', entityId: id, meta: { changed: Object.keys(input).filter((k) => k !== 'tenantId'), enabled: next.enabled } }, tx);
    });
    return presentTelegram(next);
  }

  /** Sends one message to the chat now, whatever the switches say, so the bot and chat can be checked. */
  async testTelegram(user: AuthUser, tenantId?: string) {
    const id = tenantScope(user, tenantId);
    const s = readTelegram((await this.db.tenant.findUniqueOrThrow({ where: { id }, select: { settings: true } })).settings);
    if (!telegramReady(s)) throw new BadRequestException('Set the bot token and the chat first');
    const key = process.env.SECRET_ENCRYPTION_KEY;
    try {
      await sendTelegram(openToken(s, key ? new SecretBox(key) : null), s.chatId!, 'Test message from your billing system');
      return { ok: true, error: null };
    } catch (e) {
      return { ok: false, error: (e as Error).message.slice(0, 300) };
    }
  }

  /** Puts a failed message back in the queue for another three tries. */
  async retry(user: AuthUser, id: string, tenantId?: string) {
    tenantId = tenantScope(user, tenantId);
    const { count } = await this.db.messageLog.updateMany({ where: { id, tenantId, status: 'FAILED', kind: { not: 'TEST' } }, data: { status: 'PENDING', attempts: 0, nextAttemptAt: new Date(), error: null } });
    if (count === 0) throw new NotFoundException('No failed message with that id');
    return presentMessage(await this.db.messageLog.findUniqueOrThrow({ where: { id } }));
  }
}

export const patchTelegramSchema = z
  .object({
    tenantId: z.uuid().optional(),
    enabled: z.boolean(),
    /** The bot's token from @BotFather. null removes it. */
    botToken: z.string().trim().regex(/^\d{5,15}:[A-Za-z0-9_-]{20,80}$/, 'Not a bot token').nullable(),
    chatId: z.string().trim().regex(CHAT_ID, 'Use the chat number, or @channelname').nullable(),
    events: z.object({ ticket: z.boolean(), receipt: z.boolean() }).partial(),
  })
  .partial()
  .refine((v) => Object.keys(v).filter((k) => k !== 'tenantId').length > 0, 'Nothing to update');
export type PatchTelegram = z.infer<typeof patchTelegramSchema>;

/** The token is never returned, only whether it is set. */
const presentTelegram = (s: TelegramSettings) => ({ enabled: s.enabled, ready: telegramReady(s), tokenSet: !!s.botTokenEnc, chatId: s.chatId, events: s.events, eventNames: TELEGRAM_EVENTS });

@Controller()
export class MessagingController {
  constructor(private readonly messaging: MessagingService) {}

  @Staff('messaging.manage')
  @Get('settings/reminders')
  get(@CurrentUser() user: AuthUser, @Query({ schema: tenantQuery }) q: z.infer<typeof tenantQuery>) {
    return this.messaging.get(user, q.tenantId);
  }

  @Owner()
  @Patch('settings/reminders')
  patch(@CurrentUser() user: AuthUser, @Body({ schema: patchRemindersSchema }) body: PatchReminders) {
    return this.messaging.patch(user, body);
  }

  @Owner()
  @Post('settings/reminders/test')
  @HttpCode(200)
  test(@CurrentUser() user: AuthUser, @Body({ schema: testSchema }) body: z.infer<typeof testSchema>) {
    return this.messaging.test(user, body);
  }

  /** Texts cards to a customer. Staff and resellers alike; a reseller only their own cards. */
  @Can(AccessPolicy, 'seller')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('vouchers/send')
  @HttpCode(200)
  sendCards(@CurrentUser() user: AuthUser, @Body({ schema: sendCardsSchema }) body: SendCards) {
    return this.messaging.sendCards(user, body);
  }

  @Staff('messaging.manage')
  @Get('messages')
  list(@CurrentUser() user: AuthUser, @Query({ schema: listMessagesSchema }) q: z.infer<typeof listMessagesSchema>) {
    return this.messaging.list(user, q);
  }

  @Staff('messaging.manage')
  @Post('messages/:id/retry')
  @HttpCode(200)
  retry(@CurrentUser() user: AuthUser, @Param('id') id: string, @Query({ schema: tenantQuery }) q: z.infer<typeof tenantQuery>) {
    return this.messaging.retry(user, id, q.tenantId);
  }

  @Staff('messaging.manage')
  @Get('settings/telegram')
  getTelegram(@CurrentUser() user: AuthUser, @Query({ schema: tenantQuery }) q: z.infer<typeof tenantQuery>) {
    return this.messaging.getTelegram(user, q.tenantId);
  }

  @Owner()
  @Patch('settings/telegram')
  patchTelegram(@CurrentUser() user: AuthUser, @Body({ schema: patchTelegramSchema }) body: PatchTelegram) {
    return this.messaging.patchTelegram(user, body);
  }

  @Owner()
  @Post('settings/telegram/test')
  @HttpCode(200)
  testTelegram(@CurrentUser() user: AuthUser, @Body({ schema: tenantQuery }) body: z.infer<typeof tenantQuery>) {
    return this.messaging.testTelegram(user, body.tenantId);
  }
}
