import { Body, ConflictException, Controller, Get, HttpCode, Injectable, NotFoundException, Param, Patch, Post, Query, HttpException } from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { DatabaseService, type SignupRequest } from '@app/database';
import { AccessPolicy } from '../../common/access.policy.js';
import type { AuthUser } from '../auth/auth-user.js';
import { AuditService } from '../audit/audit.service.js';
import { TenantLimitsService } from '../tenant-limits/tenant-limits.js';
import { TenantsService } from '../tenants/tenants.service.js';
import { firstInvoice } from '@app/radius';
import { PlatformTiersService, tierLimits } from '../platform-tiers/platform-tiers.js';

const text = (max: number) => z.string().trim().min(1).max(max);
export const signupSchema = z.object({
  companyName: text(120),
  contactName: text(120),
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  phone: z.string().trim().regex(/^\+?[0-9 ()-]{7,20}$/, 'A phone number'),
  tier: z.string().trim().max(40).optional(),
  desiredSlug: z.string().trim().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9-]{1,38})[a-z0-9]$/, '3 to 40 characters: lowercase letters, digits and hyphens').optional(),
  message: z.string().trim().max(1000).optional(),
  /** A hidden field real visitors leave empty; bots fill it. */
  website: z.string().max(200).optional(),
});
export type Signup = z.infer<typeof signupSchema>;

export const registerSchema = z.object({
  companyName: text(120),
  contactName: text(120),
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  phone: z.string().trim().regex(/^\+?[0-9 ()-]{7,20}$/, 'A phone number'),
  password: z.string().min(12, 'Use at least 12 characters').max(1024),
  tier: z.string().trim().min(1).max(40),
  desiredSlug: signupSchema.shape.desiredSlug,
  website: z.string().max(200).optional(),
});
export type Register = z.infer<typeof registerSchema>;

const slugBase = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
const suffix = () => Math.random().toString(36).slice(2, 8);

export const listSignupsSchema = z.object({ status: z.enum(['NEW', 'CONTACTED', 'APPROVED', 'REJECTED']).optional() });
export const updateSignupSchema = z
  .object({ status: z.enum(['NEW', 'CONTACTED', 'APPROVED', 'REJECTED']), note: z.string().trim().max(1000).nullable() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

const DAY = 86_400_000;
const present = (r: SignupRequest) => ({
  id: r.id, companyName: r.companyName, contactName: r.contactName, email: r.email, phone: r.phone, tier: r.tier, desiredSlug: r.desiredSlug,
  message: r.message, status: r.status, note: r.note, createdAt: r.createdAt.toISOString(),
});

@Injectable()
export class SignupRequestsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly tenants: TenantsService,
    private readonly limits: TenantLimitsService,
    private readonly tiers: PlatformTiersService,
  ) {}

  /**
   * Self-service: creates the provider with its first administrator and the package's limits at once, and keeps the
   * request on file (as approved) so a super admin sees who signed up. Payment is not taken here.
   */
  async register(input: Register) {
    if (input.website) return { slug: 'pending', email: input.email }; // a bot: look as if it worked, create nothing
    const tier = await this.tiers.choose(input.tier, true);
    const recent = await this.db.signupRequest.count({ where: { email: input.email, createdAt: { gt: new Date(Date.now() - DAY) } } });
    if (recent >= 3) throw new HttpException('Too many attempts. Try again later.', 429);
    const base = input.desiredSlug ?? (slugBase(input.companyName).length >= 3 ? slugBase(input.companyName) : 'net');
    const actor = { id: 'signup' } as AuthUser;
    // The main owner is the platform's first super admin: every self sign-up is theirs to see and bill.
    const owner = await this.db.user.findFirst({ where: { role: 'SUPER_ADMIN', isActive: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true } });
    let tenant: { id: string; slug: string } | null = null;
    for (let i = 0; i < 4 && !tenant; i++) {
      const slug = i === 0 && input.desiredSlug ? base : i === 0 && slugBase(input.companyName).length >= 3 ? base : `${base}-${suffix()}`;
      try {
        tenant = await this.tenants.create(actor, { slug, name: input.companyName, currency: 'SDG', admin: { email: input.email, password: input.password } }, owner?.id);
      } catch (e) {
        const taken = e instanceof HttpException && (e.getResponse() as { code?: string }).code === 'TENANT_SLUG_TAKEN';
        if (!taken || input.desiredSlug) throw e; // a chosen address that is taken is the customer's to change
      }
    }
    if (!tenant) throw new ConflictException('Could not find a free address. Try again.');
    await this.limits.write(tenant.id, tierLimits(tier), 'signup');
    // Billing starts now: the first month is due after a trial; the job issues each next one and suspends on non-payment.
    await this.db.providerBilling.create({ data: { tenantId: tenant.id, tier: input.tier, price: tier.price } });
    await this.db.providerInvoice.create({ data: firstInvoice(tenant.id, input.tier, tier.price.toString()) });
    await this.db.signupRequest.create({
      data: { companyName: input.companyName, contactName: input.contactName, email: input.email, phone: input.phone, tier: input.tier, desiredSlug: tenant.slug, status: 'APPROVED', note: 'Self-service sign-up: provider created automatically.' },
    });
    return { slug: tenant.slug, email: input.email };
  }

  async submit(input: Signup) {
    // A bot filled the hidden field: answer as if it worked, store nothing.
    if (input.website) return { received: true };
    const recent = await this.db.signupRequest.count({ where: { email: input.email, createdAt: { gt: new Date(Date.now() - DAY) } } });
    if (recent >= 3) throw new HttpException('You already sent a request. We will contact you.', 429);
    await this.db.signupRequest.create({
      data: { companyName: input.companyName, contactName: input.contactName, email: input.email, phone: input.phone, tier: input.tier ?? null, desiredSlug: input.desiredSlug ?? null, message: input.message ?? null },
    });
    return { received: true };
  }

  async list(status?: SignupRequest['status']) {
    const rows = await this.db.signupRequest.findMany({ where: status ? { status } : {}, orderBy: { createdAt: 'desc' }, take: 200 });
    return rows.map(present);
  }

  async update(user: AuthUser, id: string, changes: z.infer<typeof updateSignupSchema>) {
    const existing = await this.db.signupRequest.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Request not found');
    const row = await this.db.signupRequest.update({ where: { id }, data: { ...changes, handledBy: user.id } });
    await this.audit.record({ tenantId: null, actor: user.id, action: 'signup-request.update', entity: 'SignupRequest', entityId: id, meta: { changed: Object.keys(changes) } });
    return present(row);
  }
}

@Controller()
export class SignupRequestsController {
  constructor(private readonly signups: SignupRequestsService) {}

  /** Public: a company asks for a provider account. Throttled, and one email may send three a day. */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(201)
  @Post('signup-requests')
  submit(@Body({ schema: signupSchema }) body: Signup) {
    return this.signups.submit(body);
  }

  /** Public: a company creates its own provider account with the package it chose. Strictly throttled. */
  @Public()
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @HttpCode(201)
  @Post('signup')
  register(@Body({ schema: registerSchema }) body: Register) {
    return this.signups.register(body);
  }

  @Can(AccessPolicy, 'superAdmin')
  @Get('signup-requests')
  list(@Query({ schema: listSignupsSchema }) q: z.infer<typeof listSignupsSchema>) {
    return this.signups.list(q.status);
  }

  @Can(AccessPolicy, 'superAdmin')
  @Patch('signup-requests/:id')
  update(@CurrentUser() user: AuthUser, @Param('id', { schema: z.uuid() }) id: string, @Body({ schema: updateSignupSchema }) body: z.infer<typeof updateSignupSchema>) {
    return this.signups.update(user, id, body);
  }
}
