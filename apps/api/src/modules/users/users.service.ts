import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { DatabaseService, type User } from '@app/database';
import { isUniqueViolation } from '../../common/db-errors.js';
import { tenantScope } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { CredentialsService } from '../auth/credentials.service.js';
import type { ChangePassword, CreateUser, ListUsers, UpdateUser } from './users.schemas.js';

const present = (u: User) => ({ id: u.id, email: u.email, role: u.role, tenantId: u.tenantId, resellerId: u.resellerId, locale: u.locale, isActive: u.isActive, lastLoginAt: u.lastLoginAt, staffRoleId: u.staffRoleId });

@Injectable()
export class UsersService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly credentials: CredentialsService,
  ) {}

  /** Adds an administrator to the caller's tenant. Reseller staff are created with their reseller. */
  async create(user: AuthUser, input: CreateUser) {
    const tenantId = tenantScope(user, input.tenantId);
    if (input.staffRoleId) await this.roleOf(tenantId, input.staffRoleId);
    const passwordHash = await this.credentials.hash(input.password);
    try {
      return await this.db.$transaction(async (tx) => {
        const u = await tx.user.create({ data: { role: 'TENANT_ADMIN', tenantId, email: input.email, passwordHash, locale: input.locale, staffRoleId: input.staffRoleId ?? null } });
        await this.audit.record({ tenantId, actor: user.id, action: 'user.create', entity: 'User', entityId: u.id, meta: { email: u.email, staffRoleId: input.staffRoleId ?? null } }, tx);
        return present(u);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new ConflictException('A user with this email already exists');
      throw e;
    }
  }

  async list(user: AuthUser, q: ListUsers) {
    const tenantId = tenantScope(user, q.tenantId);
    return (await this.db.user.findMany({ where: { tenantId }, orderBy: [{ role: 'asc' }, { email: 'asc' }] })).map(present);
  }

  async update(user: AuthUser, id: string, changes: UpdateUser) {
    const target = await this.findInTenant(user, id);
    // Nobody locks themselves out by accident: the last way in must stay open.
    if (changes.isActive === false && target.id === user.id) throw new ForbiddenException('You cannot deactivate your own account');
    if (changes.staffRoleId !== undefined) {
      // A role limits an administrator; it means nothing for a reseller's staff or the platform's own accounts, and nobody narrows their own access.
      if (target.role !== 'TENANT_ADMIN') throw new BadRequestException('Only an administrator of a provider can have a role');
      if (target.id === user.id) throw new ForbiddenException('You cannot change your own role');
      if (changes.staffRoleId) await this.roleOf(target.tenantId!, changes.staffRoleId);
    }
    return this.db.$transaction(async (tx) => {
      const u = await tx.user.update({ where: { id }, data: changes });
      await this.audit.record({ tenantId: target.tenantId, actor: user.id, action: 'user.update', entity: 'User', entityId: id, meta: { changed: Object.keys(changes), ...(changes.staffRoleId !== undefined && { staffRoleId: changes.staffRoleId, was: target.staffRoleId }) } }, tx);
      return present(u);
    });
  }

  /** An administrator sets a new password for someone in their tenant (a reseller who forgot theirs). */
  async resetPassword(user: AuthUser, id: string, password: string) {
    const target = await this.findInTenant(user, id);
    const passwordHash = await this.credentials.hash(password);
    await this.db.$transaction(async (tx) => {
      await tx.user.update({ where: { id }, data: { passwordHash } });
      await this.audit.record({ tenantId: target.tenantId, actor: user.id, action: 'user.reset-password', entity: 'User', entityId: id }, tx);
    });
  }

  /** Anyone changes their own password, proving they know the current one. */
  async changeOwnPassword(user: AuthUser, input: ChangePassword) {
    const verified = await this.credentials.verify(user.email, input.currentPassword);
    if (!verified || verified.id !== user.id) throw new UnauthorizedException('The current password is wrong');
    const passwordHash = await this.credentials.hash(input.newPassword);
    await this.db.$transaction(async (tx) => {
      await tx.user.update({ where: { id: user.id }, data: { passwordHash } });
      await this.audit.record({ tenantId: user.tenantId, actor: user.id, action: 'user.change-password', entity: 'User', entityId: user.id }, tx);
    });
  }

  /** A role of this provider; another provider's is not found. */
  private async roleOf(tenantId: string, staffRoleId: string) {
    const role = await this.db.staffRole.findFirst({ where: { id: staffRoleId, tenantId }, select: { id: true } });
    if (!role) throw new NotFoundException('Role not found');
  }

  private async findInTenant(user: AuthUser, id: string): Promise<User> {
    // A super admin reaches the users of the providers they may act on, and the platform's own accounts (no provider).
    const where = user.role === 'SUPER_ADMIN' ? { id, OR: [{ tenantId: { in: user.tenantIds ?? [] } }, { tenantId: null }] } : { id, tenantId: user.tenantId ?? '' };
    const u = await this.db.user.findFirst({ where });
    if (!u) throw new NotFoundException('User not found');
    // A tenant admin never touches the platform's own accounts.
    if (u.role === 'SUPER_ADMIN' && user.role !== 'SUPER_ADMIN') throw new NotFoundException('User not found');
    return u;
  }
}
