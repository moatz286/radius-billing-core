import { createHash, timingSafeEqual } from 'node:crypto';
import { Body, Controller, ForbiddenException, Get, Headers, HttpCode, HttpStatus, Injectable, Post, Query, UnauthorizedException } from '@nestjs/common';
import { Public } from '@nestjs/authentication';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { DatabaseService, type Subscriber } from '@app/database';
import { ATTR, setSubscriberPassword } from '@app/radius';
import { CodedHttpException, ErrorCode, conflict } from '../../common/api-error.js';
import { requireIdempotencyKey } from '../../common/idempotency.js';
import { pageOf, pageSchema } from '../../common/pagination.js';
import { loadEnv } from '../../config/env.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { passwordSchema } from '../subscribers/subscribers.schemas.js';
import { SubscribersService } from '../subscribers/subscribers.service.js';
import { readCustomerApp, type CustomerAppPermission, type CustomerAppSettings } from './customer-app.settings.js';
import { CustomerTokens } from './customer-token.js';

export const appLoginSchema = z.object({ username: z.string().trim().toLowerCase().min(1).max(60), password: z.string().min(1).max(64) });
export type AppLogin = z.infer<typeof appLoginSchema>;
export const appRenewSchema = z.object({ periods: z.number().int().min(1).max(12).default(1) });
export type AppRenew = z.infer<typeof appRenewSchema>;
export const appAddOnSchema = z.object({ addOnId: z.uuid() });
export type AppAddOn = z.infer<typeof appAddOnSchema>;
export const appPasswordSchema = z.object({ currentPassword: z.string().min(1).max(64), newPassword: passwordSchema });
export type AppPassword = z.infer<typeof appPasswordSchema>;

const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60_000;

interface Session {
  sub: Subscriber;
  settings: CustomerAppSettings;
  /** The subscriber as the existing subscriber services see a caller: their reseller, or the provider. */
  actor: AuthUser;
}

/** Equal-length digests, so the comparison takes the same time whatever the passwords are. */
const sameSecret = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

@Injectable()
export class CustomerAppService {
  private readonly tokens = new CustomerTokens(loadEnv().JWT_SECRET);
  /** Wrong passwords per username, kept in this process: five in a row lock the account for 15 minutes. */
  private readonly failures = new Map<string, { count: number; until: number }>();

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly subscribers: SubscribersService,
  ) {}

  private async passwordOf(username: string): Promise<string | null> {
    return (await this.db.radcheck.findFirst({ where: { username, attribute: ATTR.password }, select: { value: true } }))?.value ?? null;
  }

  private async settingsOf(tenantId: string): Promise<CustomerAppSettings> {
    return readCustomerApp((await this.db.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { settings: true } })).settings);
  }

  async login(input: AppLogin) {
    const now = Date.now();
    const lock = this.failures.get(input.username);
    if (lock && lock.until > now) throw new CodedHttpException(HttpStatus.TOO_MANY_REQUESTS, ErrorCode.APP_ACCOUNT_LOCKED, 'Too many wrong passwords; try again in a few minutes');
    const sub = await this.db.subscriber.findUnique({ where: { username: input.username } });
    const stored = sub ? await this.passwordOf(sub.username) : null;
    // With no such account this still compares, so the time does not say whether the name exists.
    const ok = sameSecret(input.password, stored ?? '\u0000no-such-account') && !!sub && stored !== null;
    if (!ok || !sub) {
      // A lock that has run out starts the count again.
      const count = (lock && (lock.until === 0 || lock.until > now) ? lock.count : 0) + 1;
      this.failures.set(input.username, { count, until: count >= MAX_FAILURES ? now + LOCK_MS : 0 });
      throw new UnauthorizedException('Wrong username or password');
    }
    this.failures.delete(input.username);
    if (sub.status === 'TRASHED') throw new UnauthorizedException('Wrong username or password');
    if (sub.status === 'DISABLED') throw conflict(ErrorCode.SUBSCRIBER_DISABLED, 'This account is suspended; contact your provider');
    if (!(await this.settingsOf(sub.tenantId)).enabled) throw new ForbiddenException({ statusCode: 403, error: 'Forbidden', message: 'The customer app is not available', code: ErrorCode.APP_NOT_ENABLED });
    const { token, expiresAt } = this.tokens.issue(sub.id, stored!);
    await this.audit.record({ tenantId: sub.tenantId, actor: sub.id, action: 'customer-app.login', entity: 'Subscriber', entityId: sub.id });
    return { accessToken: token, tokenType: 'Bearer' as const, expiresIn: Math.floor((expiresAt.getTime() - now) / 1000), expiresAt: expiresAt.toISOString() };
  }

  /** The signed-in subscriber for a request, with the provider's current settings; refused if the token, the account or the permission is not in order. */
  async session(authorization: string | undefined, need?: CustomerAppPermission): Promise<Session> {
    const token = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1];
    const claims = token ? this.tokens.verify(token) : null;
    if (!claims) throw new UnauthorizedException('Sign in again');
    const sub = await this.db.subscriber.findUnique({ where: { id: claims.sub } });
    const stored = sub ? await this.passwordOf(sub.username) : null;
    // A password change ends every earlier session.
    if (!sub || stored === null || sub.status === 'TRASHED' || !sameSecret(this.tokens.fingerprint(stored), claims.pw)) throw new UnauthorizedException('Sign in again');
    if (sub.status === 'DISABLED') throw conflict(ErrorCode.SUBSCRIBER_DISABLED, 'This account is suspended; contact your provider');
    const settings = await this.settingsOf(sub.tenantId);
    if (!settings.enabled) throw new ForbiddenException({ statusCode: 403, error: 'Forbidden', message: 'The customer app is not available', code: ErrorCode.APP_NOT_ENABLED });
    if (need && !settings[need]) throw new ForbiddenException({ statusCode: 403, error: 'Forbidden', message: 'Your provider has not enabled this', code: ErrorCode.APP_PERMISSION_DENIED, permission: need });
    const actor: AuthUser = { id: sub.id, tenantId: sub.tenantId, resellerId: sub.resellerId, role: sub.resellerId ? 'RESELLER' : 'TENANT_ADMIN', email: '', locale: 'ar' };
    return { sub, settings, actor };
  }

  /** What the customer sees of their own account: nothing the provider wrote about them (notes, the reseller, the router address). */
  async me(s: Session) {
    const [full, plan] = await Promise.all([this.subscribers.presentOne(s.sub), this.db.plan.findUnique({ where: { id: s.sub.planId } })]);
    const { permissions } = this.describe(s.settings);
    return {
      username: full.username, fullName: full.fullName, phone: full.phone, status: full.status,
      plan: plan && { code: plan.code, name: plan.name, price: plan.price.toFixed(2), validitySeconds: plan.validitySeconds, dataMiB: plan.dataMiB === null ? null : Number(plan.dataMiB), uptimeSeconds: plan.uptimeSeconds, downKbps: plan.downKbps, upKbps: plan.upKbps },
      expiresAt: full.expiresAt, daysLeft: full.daysLeft,
      /** Credit when positive, what they owe when negative. */
      balance: full.balance, autoRenew: full.autoRenew,
      ...(s.settings.viewUsage && { online: full.online, usage: full.usage, quota: full.quota }),
      permissions,
    };
  }

  describe(settings: CustomerAppSettings) {
    return { permissions: { viewUsage: settings.viewUsage, viewLedger: settings.viewLedger, renew: settings.renew, buyAddOns: settings.buyAddOns, changePassword: settings.changePassword } };
  }

  async ledger(s: Session, q: z.infer<typeof pageSchema>) {
    const rows = await this.db.subscriberEntry.findMany({ where: { subscriberId: s.sub.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: q.limit + 1, ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}) });
    const page = pageOf(rows, q.limit);
    return { balance: s.sub.balance.toFixed(2), items: page.items.map((e) => ({ id: e.id, kind: e.kind, amount: e.amount.toFixed(2), balanceAfter: e.balanceAfter.toFixed(2), createdAt: e.createdAt })), nextCursor: page.nextCursor };
  }

  /** Pays for more of their own plan from their balance. Never takes the customer into debt. */
  async renew(s: Session, input: AppRenew, key: string) {
    const r = await this.subscribers.renew(s.actor, s.sub.id, { periods: input.periods, payWith: 'BALANCE', allowDebt: false }, key);
    return { expiresAt: r.subscriber.expiresAt, status: r.subscriber.status, balance: r.subscriber.balance, charged: r.retailTotal, replayed: 'replayed' in r ? r.replayed === true : false };
  }

  async addOns(s: Session) {
    const rows = await this.db.addOn.findMany({ where: { tenantId: s.sub.tenantId, isActive: true }, orderBy: [{ price: 'asc' }, { code: 'asc' }] });
    return rows.map((a) => ({ id: a.id, name: a.name, price: a.price.toFixed(2), extraMiB: a.extraMiB, extraSeconds: a.extraSeconds }));
  }

  async buyAddOn(s: Session, input: AppAddOn, key: string) {
    const r = await this.subscribers.buyAddOn(s.actor, s.sub.id, { addOnId: input.addOnId, payWith: 'BALANCE', allowDebt: false }, key);
    return { addOn: { id: r.addOn.id, name: r.addOn.name, extraMiB: r.addOn.extraMiB, extraSeconds: r.addOn.extraSeconds }, balance: r.subscriber.balance, charged: r.retailTotal, replayed: 'replayed' in r ? r.replayed === true : false };
  }

  async changePassword(s: Session, input: AppPassword) {
    const stored = await this.passwordOf(s.sub.username);
    if (stored === null || !sameSecret(input.currentPassword, stored)) throw new UnauthorizedException('The current password is wrong');
    await this.db.$transaction(async (tx) => {
      await setSubscriberPassword(tx, s.sub.username, input.newPassword);
      await this.audit.record({ tenantId: s.sub.tenantId, actor: s.sub.id, action: 'customer-app.password', entity: 'Subscriber', entityId: s.sub.id }, tx);
    });
    // The new password is a new fingerprint, so this session and every other one must sign in again.
    return { changed: true, signInAgain: true };
  }
}

@Controller('app')
export class CustomerAppController {
  constructor(private readonly app: CustomerAppService) {}

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('login')
  @HttpCode(200)
  login(@Body({ schema: appLoginSchema }) body: AppLogin) {
    return this.app.login(body);
  }

  @Public()
  @Get('me')
  async me(@Headers('authorization') auth?: string) {
    return this.app.me(await this.app.session(auth));
  }

  @Public()
  @Get('ledger')
  async ledger(@Headers('authorization') auth: string | undefined, @Query({ schema: pageSchema }) q: z.infer<typeof pageSchema>) {
    return this.app.ledger(await this.app.session(auth, 'viewLedger'), q);
  }

  @Public()
  @Post('renew')
  @HttpCode(200)
  async renew(@Headers('authorization') auth: string | undefined, @Headers('idempotency-key') key: string | undefined, @Body({ schema: appRenewSchema }) body: AppRenew) {
    const k = requireIdempotencyKey(key);
    return this.app.renew(await this.app.session(auth, 'renew'), body, k);
  }

  @Public()
  @Get('addons')
  async addOns(@Headers('authorization') auth?: string) {
    return this.app.addOns(await this.app.session(auth, 'buyAddOns'));
  }

  @Public()
  @Post('addons')
  @HttpCode(200)
  async buyAddOn(@Headers('authorization') auth: string | undefined, @Headers('idempotency-key') key: string | undefined, @Body({ schema: appAddOnSchema }) body: AppAddOn) {
    const k = requireIdempotencyKey(key);
    return this.app.buyAddOn(await this.app.session(auth, 'buyAddOns'), body, k);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('password')
  @HttpCode(200)
  async password(@Headers('authorization') auth: string | undefined, @Body({ schema: appPasswordSchema }) body: AppPassword) {
    return this.app.changePassword(await this.app.session(auth, 'changePassword'), body);
  }
}
