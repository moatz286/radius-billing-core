import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { CodedHttpException, conflict, ErrorCode } from '../../common/api-error.js';
import { DatabaseService, type Tenant } from '@app/database';
import { isUniqueViolation } from '../../common/db-errors.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { CredentialsService } from '../auth/credentials.service.js';
import type { CreateTenant, UpdateTenant } from './tenants.schemas.js';

export const presentTenant = (t: Tenant) => ({ id: t.id, slug: t.slug, name: t.name, currency: t.currency, status: t.status, ownerId: t.createdById, createdAt: t.createdAt });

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

  /** The platform owners a provider can be moved to. */
  async owners() {
    return this.db.user.findMany({ where: { role: 'SUPER_ADMIN', isActive: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true, email: true } });
  }

  async update(user: AuthUser, id: string, changes: UpdateTenant) {
    await this.get(user, id);
    const { ownerId, ...rest } = changes;
    if (ownerId && !(await this.db.user.findFirst({ where: { id: ownerId, role: 'SUPER_ADMIN', isActive: true }, select: { id: true } }))) {
      throw new CodedHttpException(HttpStatus.NOT_FOUND, ErrorCode.OWNER_NOT_FOUND, 'That platform owner does not exist');
    }
    return this.db.$transaction(async (tx) => {
      const t = await tx.tenant.update({ where: { id }, data: { ...rest, ...(ownerId ? { createdById: ownerId } : {}) } });
      await this.audit.record({ tenantId: id, actor: user.id, action: ownerId ? 'tenant.transfer' : 'tenant.update', entity: 'Tenant', entityId: id, meta: { changed: Object.keys(changes), ...(ownerId ? { to: ownerId } : {}) } }, tx);
      return presentTenant(t);
    });
  }

  /**
   * Deletes a provider that was never used: no customers, no vouchers, no money movements. Everything else it owns (staff,
   * plans, routers, settings, billing) goes with it; its audit trail stays. Receipt pictures already stored are not removed.
   */
  async remove(user: AuthUser, id: string) {
    const tenant = await this.get(user, id);
    await this.db.$transaction(async (tx) => {
      const [subscribers, vouchers, transactions] = await Promise.all([tx.subscriber.count({ where: { tenantId: id } }), tx.voucher.count({ where: { tenantId: id } }), tx.transaction.count({ where: { tenantId: id } })]);
      if (subscribers + vouchers + transactions > 0) throw conflict(ErrorCode.TENANT_NOT_EMPTY, 'This provider has customers, vouchers or payments, so it cannot be deleted. Suspend it instead.');
      // Every table that carries a tenant. Tables point at each other, so go round until nothing is left: a delete the database
      // refuses (a row still referenced) is undone and tried again after the others.
      const tables = (await tx.$queryRaw<{ table_name: string }[]>`SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'tenantId' AND table_name <> 'AuditLog'`).map((r) => r.table_name);
      let pending = tables;
      for (let pass = 0; pass < 6 && pending.length > 0; pass++) {
        const failed: string[] = [];
        for (const table of pending) {
          await tx.$executeRawUnsafe('SAVEPOINT del');
          try {
            await tx.$executeRawUnsafe(`DELETE FROM "${table.replace(/"/g, '')}" WHERE "tenantId" = $1::uuid`, id);
            await tx.$executeRawUnsafe('RELEASE SAVEPOINT del');
          } catch {
            await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT del');
            failed.push(table);
          }
        }
        pending = failed;
      }
      if (pending.length > 0) throw conflict(ErrorCode.TENANT_NOT_EMPTY, `Could not clear ${pending.join(', ')}`);
      await tx.tenant.delete({ where: { id } });
      await this.audit.record({ tenantId: null, actor: user.id, action: 'tenant.delete', entity: 'Tenant', entityId: id, meta: { slug: tenant.slug, name: tenant.name } }, tx);
    });
    return { deleted: true };
  }
}
