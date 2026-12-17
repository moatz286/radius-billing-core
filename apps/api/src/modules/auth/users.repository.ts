import { Injectable } from '@nestjs/common';
import { DatabaseService } from '@app/database';
import type { AuthUser } from './auth-user.js';

type UserRow = {
  id: string;
  tenantId: string | null;
  resellerId: string | null;
  role: AuthUser['role'];
  email: string;
  locale: string;
  staffRoleId?: string | null;
};

const toAuthUser = (u: UserRow, permissions: string[] | null = null, tenantIds?: string[]): AuthUser => ({
  id: u.id,
  tenantId: u.tenantId,
  resellerId: u.resellerId,
  role: u.role,
  email: u.email,
  locale: u.locale,
  permissions,
  ...(tenantIds ? { tenantIds } : {}),
});

@Injectable()
export class UsersRepository {
  constructor(private readonly db: DatabaseService) {}

  /** An active user, or null. Called on every request, so a deactivated account stops at once. */
  async findActiveById(id: string): Promise<AuthUser | null> {
    const u = await this.db.user.findFirst({ where: { id, isActive: true } });
    if (!u || !(await this.resellerIsActive(u)) || !(await this.tenantIsActive(u))) return null;
    return toAuthUser(u, await this.permissionsOf(u), await this.reachableTenants(u));
  }

  /** The providers a super admin may act on, read on every request so a new one shows at once. Nobody else has a list. */
  private async reachableTenants(u: UserRow): Promise<string[] | undefined> {
    if (u.role !== 'SUPER_ADMIN') return undefined;
    return (await this.db.tenant.findMany({ where: { OR: [{ createdById: u.id }, { createdById: null }] }, select: { id: true } })).map((t) => t.id);
  }

  /** The permissions of an administrator's staff role, read on every request so an edited role applies at once; null when they have none. A role that has gone grants nothing. */
  private async permissionsOf(u: UserRow): Promise<string[] | null> {
    if (u.role !== 'TENANT_ADMIN' || !u.staffRoleId) return null;
    return (await this.db.staffRole.findUnique({ where: { id: u.staffRoleId }, select: { permissions: true } }))?.permissions ?? [];
  }

  /** A suspended provider (unpaid package, or by a super admin) is shut out with all its staff and resellers. Platform staff have no provider. */
  private async tenantIsActive(u: UserRow): Promise<boolean> {
    if (!u.tenantId) return true;
    return (await this.db.tenant.count({ where: { id: u.tenantId, status: 'ACTIVE' } })) > 0;
  }

  /** A reseller account works only while its reseller does: deactivating one cuts off its staff. */
  private async resellerIsActive(u: UserRow): Promise<boolean> {
    if (u.role !== 'RESELLER') return true;
    if (!u.resellerId) return false;
    return (await this.db.reseller.count({ where: { id: u.resellerId, isActive: true } })) > 0;
  }

  /** The user and their hash, for sign-in only. The hash never leaves this module's callers' scope. */
  async findCredentials(email: string): Promise<{ user: AuthUser; passwordHash: string } | null> {
    const u = await this.db.user.findFirst({ where: { email: email.toLowerCase(), isActive: true } });
    return u && (await this.resellerIsActive(u)) && (await this.tenantIsActive(u)) ? { user: toAuthUser(u, await this.permissionsOf(u), await this.reachableTenants(u)), passwordHash: u.passwordHash } : null;
  }

  /** True when this token was signed out. A primary-key lookup, made on every request. */
  async isTokenRevoked(jti: string): Promise<boolean> {
    return (await this.db.revokedToken.count({ where: { jti } })) > 0;
  }

  /** Remembers a signed-out token until it would have expired, and forgets the ones that already have. */
  async revokeToken(jti: string, userId: string, expiresAt: Date): Promise<void> {
    await this.db.revokedToken.createMany({ data: [{ jti, userId, expiresAt }], skipDuplicates: true });
    await this.db.revokedToken.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  }

  updatePasswordHash(id: string, passwordHash: string) {
    return this.db.user.update({ where: { id }, data: { passwordHash } });
  }

  touchLogin(id: string) {
    return this.db.user.update({ where: { id }, data: { lastLoginAt: new Date() } });
  }

  countSuperAdmins() {
    return this.db.user.count({ where: { role: 'SUPER_ADMIN' } });
  }

  async createSuperAdmin(email: string, passwordHash: string): Promise<AuthUser> {
    return toAuthUser(
      await this.db.user.create({ data: { role: 'SUPER_ADMIN', email: email.toLowerCase(), passwordHash } }),
    );
  }
}
