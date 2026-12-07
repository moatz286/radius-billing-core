import { Body, ConflictException, Controller, Delete, Get, HttpCode, Injectable, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { DatabaseService, type StaffRole } from '@app/database';
import { AccessPolicy } from '../../common/access.policy.js';
import { ErrorCode, conflict } from '../../common/api-error.js';
import { isUniqueViolation } from '../../common/db-errors.js';
import { PERMISSIONS, PERMISSION_LIST } from '../../common/permissions.js';
import { tenantScope } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';

const permissionsSchema = z
  .array(z.enum(PERMISSION_LIST as [string, ...string[]]))
  .max(PERMISSION_LIST.length)
  .transform((list) => [...new Set(list)].sort());
const name = z.string().trim().min(1).max(60);

export const createRoleSchema = z.object({ tenantId: z.uuid().optional(), name, description: z.string().trim().max(300).optional(), permissions: permissionsSchema });
export type CreateRole = z.infer<typeof createRoleSchema>;
export const updateRoleSchema = z.object({ name, description: z.string().trim().max(300).nullable(), permissions: permissionsSchema }).partial().refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdateRole = z.infer<typeof updateRoleSchema>;
export const listRolesSchema = z.object({ tenantId: z.uuid().optional() });
export type ListRoles = z.infer<typeof listRolesSchema>;

const present = (r: StaffRole, users: number) => ({ id: r.id, name: r.name, description: r.description, permissions: r.permissions, users, createdAt: r.createdAt, updatedAt: r.updatedAt });

@Injectable()
export class StaffRolesService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  catalog() {
    return PERMISSION_LIST.map((key) => ({ key, description: PERMISSIONS[key] }));
  }

  async list(user: AuthUser, q: ListRoles) {
    const tenantId = tenantScope(user, q.tenantId);
    const [roles, counts] = await Promise.all([
      this.db.staffRole.findMany({ where: { tenantId }, orderBy: { name: 'asc' } }),
      this.db.user.groupBy({ by: ['staffRoleId'], where: { tenantId, staffRoleId: { not: null } }, _count: { _all: true } }),
    ]);
    const used = new Map(counts.map((c) => [c.staffRoleId, c._count._all]));
    return roles.map((r) => present(r, used.get(r.id) ?? 0));
  }

  async create(user: AuthUser, input: CreateRole) {
    const tenantId = tenantScope(user, input.tenantId);
    try {
      return await this.db.$transaction(async (tx) => {
        const row = await tx.staffRole.create({ data: { tenantId, name: input.name, description: input.description ?? null, permissions: input.permissions } });
        await this.audit.record({ tenantId, actor: user.id, action: 'staff-role.create', entity: 'StaffRole', entityId: row.id, meta: { name: row.name, permissions: row.permissions } }, tx);
        return present(row, 0);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new ConflictException(`A role named ${input.name} already exists`);
      throw e;
    }
  }

  private async find(user: AuthUser, id: string): Promise<StaffRole> {
    const row = await this.db.staffRole.findFirst({ where: { id, ...(user.role === 'SUPER_ADMIN' ? {} : { tenantId: user.tenantId ?? '' }) } });
    if (!row) throw new NotFoundException('Role not found');
    return row;
  }

  async update(user: AuthUser, id: string, c: UpdateRole) {
    const role = await this.find(user, id);
    try {
      return await this.db.$transaction(async (tx) => {
        const row = await tx.staffRole.update({ where: { id }, data: { name: c.name, description: c.description, permissions: c.permissions } });
        await this.audit.record({ tenantId: role.tenantId, actor: user.id, action: 'staff-role.update', entity: 'StaffRole', entityId: id, meta: { before: role.permissions, after: row.permissions, name: row.name } }, tx);
        return present(row, await tx.user.count({ where: { staffRoleId: id } }));
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new ConflictException(`A role named ${c.name} already exists`);
      throw e;
    }
  }

  async remove(user: AuthUser, id: string) {
    const role = await this.find(user, id);
    await this.db.$transaction(async (tx) => {
      const users = await tx.user.count({ where: { staffRoleId: id } });
      if (users > 0) throw conflict(ErrorCode.STAFF_ROLE_IN_USE, `${users} user(s) still have this role; give them another one first`);
      await tx.staffRole.delete({ where: { id } });
      await this.audit.record({ tenantId: role.tenantId, actor: user.id, action: 'staff-role.delete', entity: 'StaffRole', entityId: id, meta: { name: role.name } }, tx);
    });
  }
}

const idSchema = z.uuid();

/** Roles for administrators who should do only part of the work. Only an administrator without a role manages them. */
@Controller('staff-roles')
export class StaffRolesController {
  constructor(private readonly roles: StaffRolesService) {}

  /** Every permission a role can hold, with what it allows. */
  @Can(AccessPolicy, 'tenantAdmin')
  @Get('permissions')
  catalog() {
    return this.roles.catalog();
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Get()
  list(@CurrentUser() user: AuthUser, @Query({ schema: listRolesSchema }) query: ListRoles) {
    return this.roles.list(user, query);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body({ schema: createRoleSchema }) body: CreateRole) {
    return this.roles.create(user, body);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: updateRoleSchema }) body: UpdateRole) {
    return this.roles.update(user, id, body);
  }

  @Can(AccessPolicy, 'tenantAdmin')
  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    await this.roles.remove(user, id);
  }
}
