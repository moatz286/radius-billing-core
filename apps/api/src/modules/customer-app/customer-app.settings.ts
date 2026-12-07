import { Body, Controller, Get, Injectable, Patch, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { DatabaseService } from '@app/database';
import { AccessPolicy } from '../../common/access.policy.js';
import { tenantScope } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';

/** What a provider lets its customers do in the customer app. `enabled` is the master switch. */
export interface CustomerAppSettings {
  enabled: boolean;
  viewUsage: boolean;
  viewLedger: boolean;
  /** Renew one or more periods of their own plan from their balance (never into debt). */
  renew: boolean;
  buyAddOns: boolean;
  changePassword: boolean;
}
export const CUSTOMER_APP_PERMISSIONS = ['viewUsage', 'viewLedger', 'renew', 'buyAddOns', 'changePassword'] as const;
export type CustomerAppPermission = (typeof CUSTOMER_APP_PERMISSIONS)[number];

export const DEFAULT_CUSTOMER_APP: CustomerAppSettings = { enabled: false, viewUsage: true, viewLedger: true, renew: false, buyAddOns: false, changePassword: true };

/** Reads the settings out of a tenant's JSON, ignoring anything malformed (a bad value falls back to the default). */
export function readCustomerApp(settings: unknown): CustomerAppSettings {
  const raw = ((settings ?? {}) as { customerApp?: Record<string, unknown> }).customerApp ?? {};
  const flag = (k: keyof CustomerAppSettings) => (typeof raw[k] === 'boolean' ? (raw[k] as boolean) : DEFAULT_CUSTOMER_APP[k]);
  return { enabled: flag('enabled'), viewUsage: flag('viewUsage'), viewLedger: flag('viewLedger'), renew: flag('renew'), buyAddOns: flag('buyAddOns'), changePassword: flag('changePassword') };
}

const tenantQuery = z.object({ tenantId: z.uuid().optional() });
export const patchCustomerAppSchema = z
  .object({ tenantId: z.uuid().optional(), enabled: z.boolean(), viewUsage: z.boolean(), viewLedger: z.boolean(), renew: z.boolean(), buyAddOns: z.boolean(), changePassword: z.boolean() })
  .partial()
  .refine((v) => Object.keys(v).filter((k) => k !== 'tenantId').length > 0, 'Nothing to update');
export type PatchCustomerApp = z.infer<typeof patchCustomerAppSchema>;

@Injectable()
export class CustomerAppSettingsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  async get(user: AuthUser, tenantId?: string): Promise<CustomerAppSettings> {
    const tenant = await this.db.tenant.findUniqueOrThrow({ where: { id: tenantScope(user, tenantId) } });
    return readCustomerApp(tenant.settings);
  }

  /** Changes only what is sent, and only this key of the tenant's settings. */
  async patch(user: AuthUser, input: PatchCustomerApp): Promise<CustomerAppSettings> {
    const id = tenantScope(user, input.tenantId);
    const { tenantId: _ignored, ...changes } = input;
    const next = { ...(await this.get(user, input.tenantId)), ...changes };
    await this.db.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE "Tenant" SET settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{customerApp}', ${JSON.stringify(next)}::jsonb) WHERE id = ${id}::uuid`;
      await this.audit.record({ tenantId: id, actor: user.id, action: 'tenant.customer-app-settings', entity: 'Tenant', entityId: id, meta: { changed: Object.keys(changes), to: next } }, tx);
    });
    return next;
  }
}

@Controller('settings/customer-app')
export class CustomerAppSettingsController {
  constructor(private readonly settings: CustomerAppSettingsService) {}

  @Can(AccessPolicy, 'tenantAdmin')
  @Get()
  get(@CurrentUser() user: AuthUser, @Query({ schema: tenantQuery }) q: z.infer<typeof tenantQuery>) {
    return this.settings.get(user, q.tenantId);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Patch()
  patch(@CurrentUser() user: AuthUser, @Body({ schema: patchCustomerAppSchema }) body: PatchCustomerApp) {
    return this.settings.patch(user, body);
  }
}
