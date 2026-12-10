import { Body, Controller, Get, Header, Injectable, Module, NotFoundException, Param, Patch, Query, Req } from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import type { Request } from 'express';
import { DatabaseModule, DatabaseService } from '@app/database';
import { AccessPolicy } from '../../common/access.policy.js';
import { Owner } from '../../common/owner.decorator.js';
import { Staff } from '../../common/staff.decorator.js';
import { resellerScope, tenantScope } from '../../common/tenancy/tenant-scope.js';
import { saleTotal } from '../../common/money.js';
import { loadEnv } from '../../config/env.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { PaymentsModule } from '../payments/payments.module.js';
import { PaymentsApiService } from '../payments/payments.service.js';
import { presentPlan } from '../plans/plans.service.js';

/** A provider's public store page: switched on by the platform owner, branded by the provider's settings. */
export interface StorefrontSettings {
  enabled: boolean;
  title: string;
  description: string;
  logoUrl: string | null;
  primaryColor: string;
  contactPhone: string | null;
  whatsapp: string | null;
  /** Plans on show; null: every active plan. */
  planIds: string[] | null;
}
export const DEFAULT_STOREFRONT: StorefrontSettings = { enabled: false, title: '', description: '', logoUrl: null, primaryColor: '#0b6cff', contactPhone: null, whatsapp: null, planIds: null };

const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use a colour such as #0b6cff');
const phone = z.string().trim().regex(/^\+?[0-9 ()-]{6,20}$/, 'Use a phone number');
const httpsUrl = z.url({ protocol: /^https$/, message: 'Use an https:// address' }).max(500);

export function readStorefront(settings: unknown): StorefrontSettings {
  const raw = ((settings ?? {}) as { storefront?: Record<string, unknown> }).storefront ?? {};
  const str = (k: string, max: number) => (typeof raw[k] === 'string' && (raw[k] as string).length <= max ? (raw[k] as string) : null);
  return {
    enabled: raw.enabled === true,
    title: str('title', 80) ?? '',
    description: str('description', 600) ?? '',
    logoUrl: str('logoUrl', 500),
    primaryColor: color.safeParse(raw.primaryColor).success ? (raw.primaryColor as string) : DEFAULT_STOREFRONT.primaryColor,
    contactPhone: str('contactPhone', 20),
    whatsapp: str('whatsapp', 20),
    planIds: Array.isArray(raw.planIds) ? raw.planIds.filter((x): x is string => typeof x === 'string').slice(0, 200) : null,
  };
}

const tenantQuery = z.object({ tenantId: z.uuid().optional() });
export const patchStorefrontSchema = z
  .object({
    tenantId: z.uuid().optional(),
    enabled: z.boolean(),
    title: z.string().trim().max(80),
    description: z.string().trim().max(600),
    logoUrl: httpsUrl.nullable(),
    primaryColor: color,
    contactPhone: phone.nullable(),
    whatsapp: phone.nullable(),
    planIds: z.array(z.uuid()).max(200).nullable(),
  })
  .partial()
  .refine((v) => Object.keys(v).filter((k) => k !== 'tenantId').length > 0, 'Nothing to update');
export type PatchStorefront = z.infer<typeof patchStorefrontSchema>;

@Injectable()
export class StorefrontService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly payments: PaymentsApiService,
  ) {}

  async get(user: AuthUser, tenantId?: string): Promise<StorefrontSettings> {
    return readStorefront((await this.db.tenant.findUniqueOrThrow({ where: { id: tenantScope(user, tenantId) } })).settings);
  }

  async patch(user: AuthUser, input: PatchStorefront): Promise<StorefrontSettings> {
    const id = tenantScope(user, input.tenantId);
    const { tenantId: _ignored, ...changes } = input;
    if (changes.planIds) {
      const found = await this.db.plan.count({ where: { id: { in: changes.planIds }, tenantId: id } });
      if (found !== new Set(changes.planIds).size) throw new NotFoundException('One of the plans was not found');
    }
    const next = { ...(await this.get(user, input.tenantId)), ...changes };
    await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE "Tenant" SET settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{storefront}', ${JSON.stringify(next)}::jsonb) WHERE id = ${id}::uuid`;
      await this.audit.record({ tenantId: id, actor: user.id, action: 'tenant.storefront-settings', entity: 'Tenant', entityId: id, meta: { changed: Object.keys(changes) } }, tx);
    });
    return next;
  }

  /** The public store: the portal's plans and payment details plus the provider's branding. 404 while it is switched off. */
  async publicStore(slug: string) {
    const tenant = await this.db.tenant.findFirst({ where: { slug, status: 'ACTIVE' } });
    if (!tenant) throw new NotFoundException('Not found');
    const s = readStorefront(tenant.settings);
    if (!s.enabled) throw new NotFoundException('Not found');
    const info = await this.payments.portalInfo(slug);
    const plans = s.planIds ? info.plans.filter((p) => s.planIds!.includes(p.id)) : info.plans;
    const base = loadEnv().STORE_BASE_URL;
    return {
      slug,
      name: tenant.name,
      title: s.title || tenant.name,
      description: s.description,
      logoUrl: s.logoUrl,
      primaryColor: s.primaryColor,
      contactPhone: s.contactPhone,
      whatsapp: s.whatsapp,
      currency: info.currency,
      acceptingPayments: info.acceptingPayments,
      payTo: info.payTo,
      buyUrl: base ? `${base.replace(/\/$/, '')}/${slug}` : null,
      plans,
    };
  }

  /**
   * The point of sale's price list: active plans with the price the signed-in seller pays. A reseller gets their discount; an administrator
   * sells at the plan price. Everything a web POS needs to show before it posts to /pos/sales.
   */
  async posCatalog(user: AuthUser, tenantIdParam?: string) {
    const tenantId = tenantScope(user, tenantIdParam);
    const resellerId = resellerScope(user);
    const reseller = resellerId ? await this.db.reseller.findFirst({ where: { id: resellerId, tenantId } }) : null;
    const plans = await this.db.plan.findMany({ where: { tenantId, isActive: true }, orderBy: [{ price: 'asc' }, { code: 'asc' }] });
    return {
      discountPct: reseller ? reseller.discountPct.toFixed(2) : '0.00',
      plans: plans.map((p) => ({ ...presentPlan(p), cost: reseller ? saleTotal(p.price, 1, reseller.discountPct).toFixed(2) : p.price.toFixed(2) })),
    };
  }

  /** A small script a provider pastes into its own site: it shows the store's plans where `<div id="radius-store">` stands (or in a floating box). */
  widgetScript(slug: string, apiOrigin: string): string {
    return `(function(){var s=${JSON.stringify(slug)},o=${JSON.stringify(apiOrigin)};
var el=document.getElementById('radius-store');if(!el){el=document.createElement('div');document.body.appendChild(el);}
function t(x){return document.createTextNode(x==null?'':String(x));}
function n(tag,css,kids){var e=document.createElement(tag);if(css)e.style.cssText=css;(kids||[]).forEach(function(k){e.appendChild(typeof k==='string'?t(k):k);});return e;}
fetch(o+'/store/'+encodeURIComponent(s)).then(function(r){if(!r.ok)throw 0;return r.json();}).then(function(d){
var c=d.primaryColor||'#0b6cff';var box=n('div','font-family:system-ui,sans-serif;max-width:420px;border:1px solid #dde;border-radius:12px;padding:16px;direction:rtl');
box.appendChild(n('h3','margin:0 0 4px;color:'+c,[d.title]));if(d.description)box.appendChild(n('p','margin:0 0 12px;color:#556',[d.description]));
d.plans.forEach(function(p){var row=n('div','display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-top:1px solid #eef',[n('span','',[p.name]),n('b','',[p.price+' '+d.currency])]);box.appendChild(row);});
var href=d.buyUrl||(d.whatsapp?'https://wa.me/'+d.whatsapp.replace(/\\D/g,''):null);
if(href){var a=n('a','display:block;margin-top:12px;text-align:center;padding:10px;border-radius:8px;background:'+c+';color:#fff;text-decoration:none',[d.buyUrl?'Buy now':'WhatsApp']);a.href=href;a.target='_blank';a.rel='noopener';box.appendChild(a);}
el.appendChild(box);}).catch(function(){});})();`;
  }
}

const slugSchema = z.string().regex(/^[a-z0-9-]{2,40}$/);

@Controller()
export class StorefrontController {
  constructor(private readonly store: StorefrontService) {}

  @Staff('hotspot.manage')
  @Get('settings/storefront')
  get(@CurrentUser() user: AuthUser, @Query({ schema: tenantQuery }) q: z.infer<typeof tenantQuery>) {
    return this.store.get(user, q.tenantId);
  }

  @Owner()
  @Patch('settings/storefront')
  patch(@CurrentUser() user: AuthUser, @Body({ schema: patchStorefrontSchema }) body: PatchStorefront) {
    return this.store.patch(user, body);
  }

  /** Public: the provider's store (branding, plans, how to pay). Readable from any website. */
  @Public()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Header('Access-Control-Allow-Origin', '*')
  @Header('Cache-Control', 'public, max-age=30')
  @Get('store/:slug')
  storePage(@Param('slug', { schema: slugSchema }) slug: string) {
    return this.store.publicStore(slug);
  }

  /** Public: `<script src=".../store/<slug>/widget.js"></script>` puts the store's price list on any page. */
  @Public()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Header('Content-Type', 'application/javascript; charset=utf-8')
  @Header('Access-Control-Allow-Origin', '*')
  @Header('Cache-Control', 'public, max-age=300')
  @Get('store/:slug/widget.js')
  widget(@Param('slug', { schema: slugSchema }) slug: string, @Req() req: Request) {
    return this.store.widgetScript(slug, loadEnv().PUBLIC_API_URL?.replace(/\/$/, '') ?? `${req.protocol}://${req.get('host')}`);
  }

  /** The web POS's price list for the signed-in seller: each plan with the seller's own cost. */
  @Can(AccessPolicy, 'seller')
  @Get('pos/catalog')
  catalog(@CurrentUser() user: AuthUser, @Query({ schema: tenantQuery }) q: z.infer<typeof tenantQuery>) {
    return this.store.posCatalog(user, q.tenantId);
  }
}

@Module({ imports: [DatabaseModule, PaymentsModule], controllers: [StorefrontController], providers: [StorefrontService] })
export class StorefrontModule {}
