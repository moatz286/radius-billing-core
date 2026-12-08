import { Injectable, NotFoundException } from '@nestjs/common';
import { conflict, ErrorCode } from '../../common/api-error.js';
import { DatabaseService, type Tenant } from '@app/database';
import { isUniqueViolation } from '../../common/db-errors.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { CredentialsService } from '../auth/credentials.service.js';
import type { CreateTenant, UpdateTenant } from './tenants.schemas.js';

export const presentTenant = (t: Tenant) => ({ id: t.id, slug: t.slug, name: t.name, currency: t.currency, status: t.status, createdAt: t.createdAt });

/** Slugs that would collide with the app's own routes or read as official. */
const RESERVED = new Set(['admin', 'api', 'portal', 'www', 'app', 'static', 'health', 'ready', 'auth', 'docs']);

@Injectable()
export class TenantsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly credentials: CredentialsService,
  ) {}

  /** Onboards a provider with its first administrator. Platform operators only. */
  /** `ownerId` assigns the provider to a super admin when the creator is not one (a self sign-up goes to the platform's main owner). */
  async create(user: AuthUser, input: CreateTenant, ownerId?: string) {
    if (RESERVED.has(input.slug)) throw conflict(ErrorCode.TENANT_SLUG_RESERVED, `The address "${input.slug}" is reserved`);
    const passwordHash = await this.credentials.hash(input.admin.password);
    try {
      return await this.db.$transaction(async (tx) => {
        const tenant = await tx.tenant.create({ data: { slug: input.slug, name: input.name, currency: input.currency, createdById: user.role === 'SUPER_ADMIN' ? user.id : (ownerId ?? null) } });
        await tx.user.create({ data: { role: 'TENANT_ADMIN', tenantId: tenant.id, email: input.admin.email, passwordHash } });
        await this.audit.record({ tenantId: tenant.id, actor: user.id, action: 'tenant.create', entity: 'Tenant', entityId: tenant.id, meta: { slug: tenant.slug } }, tx);
        return presentTenant(tenant);
      });
    } catch (e) {
      if (isUniqueViolation(e)) {
        // The driver does not always say which column collided, so ask the database rather than guess.
        const emailUsed = isUniqueViolation(e, 'email') || (await this.db.user.findUnique({ where: { email: input.admin.email }, select: { id: true } })) !== null;
        if (emailUsed) throw conflict(ErrorCode.EMAIL_TAKEN, 'A user with this email already exists');
        throw conflict(ErrorCode.TENANT_SLUG_TAKEN, `The address "${input.slug}" is taken`);
      }
      throw e;
    }
  }

  /** A super admin works with the providers they created, and with those that signed up on their own. */
  private visibleTo(user: AuthUser) {
    return { OR: [{ createdById: user.id }, { createdById: null }] };
  }

  async list(user: AuthUser) {
    return (await this.db.tenant.findMany({ where: this.visibleTo(user), orderBy: { createdAt: 'asc' } })).map(presentTenant);
  }

  async get(user: AuthUser, id: string) {
    const t = await this.db.tenant.findFirst({ where: { id, ...this.visibleTo(user) } });
    if (!t) throw new NotFoundException('Tenant not found');
    return presentTenant(t);
  }

  async update(user: AuthUser, id: string, changes: UpdateTenant) {
    await this.get(user, id);
    return this.db.$transaction(async (tx) => {
      const t = await tx.tenant.update({ where: { id }, data: changes });
      await this.audit.record({ tenantId: id, actor: user.id, action: 'tenant.update', entity: 'Tenant', entityId: id, meta: { changed: Object.keys(changes) } }, tx);
      return presentTenant(t);
    });
  }
}
