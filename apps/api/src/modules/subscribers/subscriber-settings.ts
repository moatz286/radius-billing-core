import { Body, Controller, Get, Injectable, Patch, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { DatabaseService } from '@app/database';
import { previewSubscriberPolicy, readSubscriberPolicy } from '@app/radius';
import { AccessPolicy } from '../../common/access.policy.js';
import { tenantScope } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';

const tenantQuery = z.object({ tenantId: z.uuid().optional() });

export const patchSubscriberSettingsSchema = z
  .object({
    tenantId: z.uuid().optional(),
    /** Khartoum hour 0-23, or null for "the moment the period is up". */
    expiryHour: z.number().int().min(0).max(23).nullable(),
    stopDebtors: z.object({ enabled: z.boolean(), afterDays: z.number().int().min(1).max(60) }).partial().refine((v) => Object.keys(v).length > 0, 'Nothing to change'),
    deleteExpired: z.object({ enabled: z.boolean(), afterMonths: z.number().int().min(1).max(24) }).partial().refine((v) => Object.keys(v).length > 0, 'Nothing to change'),
  })
  .partial()
  .refine((v) => Object.keys(v).filter((k) => k !== 'tenantId').length > 0, 'Nothing to update');
export type PatchSubscriberSettings = z.infer<typeof patchSubscriberSettingsSchema>;

@Injectable()
export class SubscriberSettingsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  async get(user: AuthUser, tenantId?: string) {
    const id = tenantScope(user, tenantId);
    const tenant = await this.db.tenant.findUniqueOrThrow({ where: { id } });
    return readSubscriberPolicy(tenant.settings);
  }

  /** Changes only what is sent; the rest of the tenant's settings (payments, ...) is never touched. */
  async patch(user: AuthUser, input: PatchSubscriberSettings) {
    const id = tenantScope(user, input.tenantId);
    const current = await this.get(user, input.tenantId);
    const next = {
      expiryHour: input.expiryHour !== undefined ? input.expiryHour : current.expiryHour,
      stopDebtors: { ...current.stopDebtors, ...input.stopDebtors },
      deleteExpired: { ...current.deleteExpired, ...input.deleteExpired },
    };
    await this.db.$transaction(async (tx) => {
      // One atomic write of just this key, so a concurrent payment-settings change is not overwritten.
      await tx.$executeRaw`UPDATE "Tenant" SET settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{subscribers}', ${JSON.stringify(next)}::jsonb) WHERE id = ${id}::uuid`;
      await this.audit.record({ tenantId: id, actor: user.id, action: 'tenant.subscriber-settings', entity: 'Tenant', entityId: id, meta: { changed: Object.keys(input).filter((k) => k !== 'tenantId'), to: next } }, tx);
    });
    return { ...next, preview: await previewSubscriberPolicy(this.db, id, next) };
  }

  /** How many subscribers the policies would act on right now, so an admin can see before switching one on. */
  async preview(user: AuthUser, tenantId?: string) {
    const id = tenantScope(user, tenantId);
    return previewSubscriberPolicy(this.db, id, await this.get(user, tenantId));
  }
}

@Controller('settings/subscribers')
export class SubscriberSettingsController {
  constructor(private readonly settings: SubscriberSettingsService) {}

  @Can(AccessPolicy, 'tenantAdmin')
  @Get()
  get(@CurrentUser() user: AuthUser, @Query({ schema: tenantQuery }) q: z.infer<typeof tenantQuery>) {
    return this.settings.get(user, q.tenantId);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Get('preview')
  preview(@CurrentUser() user: AuthUser, @Query({ schema: tenantQuery }) q: z.infer<typeof tenantQuery>) {
    return this.settings.preview(user, q.tenantId);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Patch()
  patch(@CurrentUser() user: AuthUser, @Body({ schema: patchSubscriberSettingsSchema }) body: PatchSubscriberSettings) {
    return this.settings.patch(user, body);
  }
}
