import { BadRequestException, Body, Controller, Delete, Get, Header, Injectable, Module, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { DatabaseModule, DatabaseService, type HotspotAnnouncement } from '@app/database';
import { Owner } from '../../common/owner.decorator.js';
import { Staff } from '../../common/staff.decorator.js';
import { tenantScope, tenantWhere } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';

/** What a provider shows on its hotspot login page and lets through before login (the walled garden). */
export interface HotspotSettings {
  title: string;
  welcome: string;
  logoUrl: string | null;
  primaryColor: string;
  supportPhone: string | null;
  terms: string | null;
  /** Hosts a customer can reach before logging in (the payment page, the provider's site). */
  walledGarden: string[];
}
export const DEFAULT_HOTSPOT: HotspotSettings = { title: '', welcome: '', logoUrl: null, primaryColor: '#0b6cff', supportPhone: null, terms: null, walledGarden: [] };

const HOST = /^(\*\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
export const hostSchema = z.string().trim().toLowerCase().max(253).regex(HOST, 'Use a host name such as pay.example.com or *.example.com');
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use a colour such as #0b6cff');
const httpsUrl = z.url({ protocol: /^https$/, message: 'Use an https:// address' }).max(500);

/** Reads the settings out of a tenant's JSON, ignoring anything malformed. */
export function readHotspot(settings: unknown): HotspotSettings {
  const raw = ((settings ?? {}) as { hotspot?: Record<string, unknown> }).hotspot ?? {};
  const str = (k: keyof HotspotSettings, max: number) => (typeof raw[k] === 'string' && (raw[k] as string).length <= max ? (raw[k] as string) : null);
  return {
    title: str('title', 80) ?? DEFAULT_HOTSPOT.title,
    welcome: str('welcome', 500) ?? DEFAULT_HOTSPOT.welcome,
    logoUrl: str('logoUrl', 500),
    primaryColor: color.safeParse(raw.primaryColor).success ? (raw.primaryColor as string) : DEFAULT_HOTSPOT.primaryColor,
    supportPhone: str('supportPhone', 30),
    terms: str('terms', 2000),
    walledGarden: Array.isArray(raw.walledGarden) ? raw.walledGarden.filter((h): h is string => typeof h === 'string' && HOST.test(h)).slice(0, 50) : [],
  };
}

const tenantQuery = z.object({ tenantId: z.uuid().optional() });
export const patchHotspotSchema = z
  .object({
    tenantId: z.uuid().optional(),
    title: z.string().trim().max(80),
    welcome: z.string().trim().max(500),
    logoUrl: httpsUrl.nullable(),
    primaryColor: color,
    supportPhone: z.string().trim().max(30).nullable(),
    terms: z.string().trim().max(2000).nullable(),
    walledGarden: z.array(hostSchema).max(50).transform((l) => [...new Set(l)]),
  })
  .partial()
  .refine((v) => Object.keys(v).filter((k) => k !== 'tenantId').length > 0, 'Nothing to update');
export type PatchHotspot = z.infer<typeof patchHotspotSchema>;

const text = z.string().trim().min(1);
export const createAnnouncementSchema = z
  .object({ tenantId: z.uuid().optional(), title: text.max(120), body: text.max(1000), startsAt: z.coerce.date().optional(), endsAt: z.coerce.date().optional(), isActive: z.boolean().default(true) })
  .refine((v) => !v.startsAt || !v.endsAt || v.startsAt < v.endsAt, { path: ['endsAt'], message: 'endsAt must be after startsAt' });
export type CreateAnnouncement = z.infer<typeof createAnnouncementSchema>;
export const updateAnnouncementSchema = z
  .object({ title: text.max(120), body: text.max(1000), startsAt: z.coerce.date().nullable(), endsAt: z.coerce.date().nullable(), isActive: z.boolean() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update')
  .refine((v) => !v.startsAt || !v.endsAt || v.startsAt < v.endsAt, { path: ['endsAt'], message: 'endsAt must be after startsAt' });
export type UpdateAnnouncement = z.infer<typeof updateAnnouncementSchema>;
export const listAnnouncementsSchema = z.object({ tenantId: z.uuid().optional(), active: z.stringbool().optional() });

export const presentAnnouncement = (a: HotspotAnnouncement, now = new Date()) => ({
  id: a.id,
  title: a.title,
  body: a.body,
  startsAt: a.startsAt,
  endsAt: a.endsAt,
  isActive: a.isActive,
  /** Showing now: switched on and inside its dates. */
  live: a.isActive && (!a.startsAt || a.startsAt <= now) && (!a.endsAt || a.endsAt > now),
  createdAt: a.createdAt,
});

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * The login page a MikroTik hotspot serves (its `login.html`): the provider's title, welcome text, notices and terms around a plain
 * username and password form. The `$(…)` words are the router's own and are filled in on the router. Everything the provider typed is escaped.
 */
export function renderLoginPage(name: string, s: HotspotSettings, notices: { title: string; body: string }[]): string {
  const title = esc(s.title || name);
  const logo = s.logoUrl ? `<img class="logo" src="${esc(s.logoUrl)}" alt="">` : '';
  const items = notices.map((n) => `<div class="notice"><b>${esc(n.title)}</b><p>${esc(n.body)}</p></div>`).join('');
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;background:#f4f6fa;margin:0;display:flex;justify-content:center}main{background:#fff;max-width:380px;width:100%;margin:24px 12px;padding:24px;border-radius:12px;box-shadow:0 2px 12px #0002}
.logo{display:block;max-height:72px;margin:0 auto 12px}h1{font-size:20px;text-align:center;color:${esc(s.primaryColor)}}input{width:100%;box-sizing:border-box;padding:12px;margin:6px 0;border:1px solid #ccd;border-radius:8px;font-size:16px}
button{width:100%;padding:12px;border:0;border-radius:8px;background:${esc(s.primaryColor)};color:#fff;font-size:16px;margin-top:8px}.notice{background:#fff8e1;border-radius:8px;padding:8px 12px;margin:8px 0}.notice p{margin:4px 0}small{display:block;color:#667;margin-top:12px;text-align:center}</style></head>
<body><main>${logo}<h1>${title}</h1>${s.welcome ? `<p>${esc(s.welcome)}</p>` : ''}${items}
$(if error)<p style="color:#c00">$(error)</p>$(endif)
<form name="login" action="$(link-login-only)" method="post">
<input type="hidden" name="dst" value="$(link-orig)"><input type="hidden" name="popup" value="true">
<input name="username" value="$(username)" placeholder="Voucher / username" autocomplete="username" autocapitalize="characters">
<input name="password" type="password" placeholder="Password (leave empty for a voucher)" autocomplete="current-password">
<button type="submit">Login</button></form>
${s.supportPhone ? `<small>${esc(s.supportPhone)}</small>` : ''}${s.terms ? `<small>${esc(s.terms)}</small>` : ''}
</main></body></html>`;
}

/** RouterOS commands that replace this platform's walled-garden entries with the provider's list. */
export function walledGardenScript(hosts: string[]): string {
  const lines = ['# Walled garden: hosts reachable before login. Safe to run again; it replaces its own entries.', ':foreach i in=[/ip hotspot walled-garden find where comment="radius-billing"] do={ /ip hotspot walled-garden remove $i }'];
  for (const h of hosts) lines.push(`/ip hotspot walled-garden add dst-host="${h}" comment="radius-billing"`);
  return `${lines.join('\n')}\n`;
}

@Injectable()
export class HotspotService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  async get(user: AuthUser, tenantId?: string): Promise<HotspotSettings> {
    return readHotspot((await this.db.tenant.findUniqueOrThrow({ where: { id: tenantScope(user, tenantId) } })).settings);
  }

  async patch(user: AuthUser, input: PatchHotspot): Promise<HotspotSettings> {
    const id = tenantScope(user, input.tenantId);
    const { tenantId: _ignored, ...changes } = input;
    const next = { ...(await this.get(user, input.tenantId)), ...changes };
    await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE "Tenant" SET settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{hotspot}', ${JSON.stringify(next)}::jsonb) WHERE id = ${id}::uuid`;
      await this.audit.record({ tenantId: id, actor: user.id, action: 'tenant.hotspot-settings', entity: 'Tenant', entityId: id, meta: { changed: Object.keys(changes) } }, tx);
    });
    return next;
  }

  async walledGarden(user: AuthUser, tenantId?: string): Promise<string> {
    return walledGardenScript((await this.get(user, tenantId)).walledGarden);
  }

  async createAnnouncement(user: AuthUser, input: CreateAnnouncement) {
    const tenantId = tenantScope(user, input.tenantId);
    return this.db.$transaction(async (tx) => {
      const row = await tx.hotspotAnnouncement.create({ data: { tenantId, title: input.title, body: input.body, startsAt: input.startsAt, endsAt: input.endsAt, isActive: input.isActive, createdBy: user.id } });
      await this.audit.record({ tenantId, actor: user.id, action: 'hotspot-announcement.create', entity: 'HotspotAnnouncement', entityId: row.id, meta: { title: row.title } }, tx);
      return presentAnnouncement(row);
    });
  }

  async listAnnouncements(user: AuthUser, q: z.infer<typeof listAnnouncementsSchema>) {
    const rows = await this.db.hotspotAnnouncement.findMany({ where: { tenantId: tenantScope(user, q.tenantId), ...(q.active === undefined ? {} : { isActive: q.active }) }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    return rows.map((r) => presentAnnouncement(r));
  }

  async updateAnnouncement(user: AuthUser, id: string, changes: UpdateAnnouncement) {
    const existing = await this.db.hotspotAnnouncement.findFirst({ where: { id, ...tenantWhere(user) } });
    if (!existing) throw new NotFoundException('Announcement not found');
    const startsAt = changes.startsAt === undefined ? existing.startsAt : changes.startsAt;
    const endsAt = changes.endsAt === undefined ? existing.endsAt : changes.endsAt;
    if (startsAt && endsAt && startsAt >= endsAt) throw new BadRequestException('endsAt must be after startsAt');
    return this.db.$transaction(async (tx) => {
      const row = await tx.hotspotAnnouncement.update({ where: { id }, data: changes });
      await this.audit.record({ tenantId: existing.tenantId, actor: user.id, action: 'hotspot-announcement.update', entity: 'HotspotAnnouncement', entityId: id, meta: { changed: Object.keys(changes) } }, tx);
      return presentAnnouncement(row);
    });
  }

  async removeAnnouncement(user: AuthUser, id: string) {
    const existing = await this.db.hotspotAnnouncement.findFirst({ where: { id, ...tenantWhere(user) } });
    if (!existing) throw new NotFoundException('Announcement not found');
    await this.db.$transaction(async (tx) => {
      await tx.hotspotAnnouncement.delete({ where: { id } });
      await this.audit.record({ tenantId: existing.tenantId, actor: user.id, action: 'hotspot-announcement.delete', entity: 'HotspotAnnouncement', entityId: id, meta: { title: existing.title } }, tx);
    });
    return { deleted: true };
  }

  /** What the customer's login page needs, by provider slug. Public: the walled garden is not part of it. */
  async publicPage(slug: string) {
    const tenant = await this.db.tenant.findFirst({ where: { slug, status: 'ACTIVE' } });
    if (!tenant) throw new NotFoundException('Not found');
    const settings = readHotspot(tenant.settings);
    const now = new Date();
    const notices = (await this.db.hotspotAnnouncement.findMany({ where: { tenantId: tenant.id, isActive: true, AND: [{ OR: [{ startsAt: null }, { startsAt: { lte: now } }] }, { OR: [{ endsAt: null }, { endsAt: { gt: now } }] }] }, orderBy: { createdAt: 'desc' }, take: 10 })).map((a) => ({ title: a.title, body: a.body }));
    const { walledGarden: _hidden, ...page } = settings;
    return { name: tenant.name, settings, page: { ...page, title: page.title || tenant.name }, notices };
  }
}

const idSchema = z.uuid();
const slugSchema = z.string().regex(/^[a-z0-9-]{2,40}$/);

@Controller()
export class HotspotController {
  constructor(private readonly hotspot: HotspotService) {}

  @Staff('hotspot.manage')
  @Get('settings/hotspot')
  get(@CurrentUser() user: AuthUser, @Query({ schema: tenantQuery }) q: z.infer<typeof tenantQuery>) {
    return this.hotspot.get(user, q.tenantId);
  }

  @Owner()
  @Patch('settings/hotspot')
  patch(@CurrentUser() user: AuthUser, @Body({ schema: patchHotspotSchema }) body: PatchHotspot) {
    return this.hotspot.patch(user, body);
  }

  /** RouterOS commands for the walled garden; paste them into the router's terminal. */
  @Staff('devices.manage')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  @Header('Cache-Control', 'private, no-store')
  @Get('settings/hotspot/walled-garden.rsc')
  walledGarden(@CurrentUser() user: AuthUser, @Query({ schema: tenantQuery }) q: z.infer<typeof tenantQuery>) {
    return this.hotspot.walledGarden(user, q.tenantId);
  }

  @Staff('hotspot.manage')
  @Post('hotspot-announcements')
  create(@CurrentUser() user: AuthUser, @Body({ schema: createAnnouncementSchema }) body: CreateAnnouncement) {
    return this.hotspot.createAnnouncement(user, body);
  }

  @Staff('hotspot.manage')
  @Get('hotspot-announcements')
  list(@CurrentUser() user: AuthUser, @Query({ schema: listAnnouncementsSchema }) q: z.infer<typeof listAnnouncementsSchema>) {
    return this.hotspot.listAnnouncements(user, q);
  }

  @Staff('hotspot.manage')
  @Patch('hotspot-announcements/:id')
  update(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: updateAnnouncementSchema }) body: UpdateAnnouncement) {
    return this.hotspot.updateAnnouncement(user, id, body);
  }

  @Staff('hotspot.manage')
  @Delete('hotspot-announcements/:id')
  remove(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.hotspot.removeAnnouncement(user, id);
  }

  /** Public: the login page's title, colours, welcome text and notices, as data. */
  @Public()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Header('Access-Control-Allow-Origin', '*')
  @Get('portal/:slug/hotspot')
  async page(@Param('slug', { schema: slugSchema }) slug: string) {
    const { page, notices, name } = await this.hotspot.publicPage(slug);
    return { name, ...page, notices };
  }

  /** Public: the same, as the `login.html` file for the router's hotspot (download it onto the router). */
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'public, max-age=60')
  @Get('portal/:slug/hotspot/login.html')
  async loginPage(@Param('slug', { schema: slugSchema }) slug: string) {
    const { settings, notices, name } = await this.hotspot.publicPage(slug);
    return renderLoginPage(name, settings, notices);
  }
}

@Module({ imports: [DatabaseModule], controllers: [HotspotController], providers: [HotspotService] })
export class HotspotModule {}
