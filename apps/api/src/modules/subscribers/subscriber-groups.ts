import { Body, ConflictException, Controller, Delete, Get, HttpCode, Injectable, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { DatabaseService, type SubscriberGroup } from '@app/database';
import { AccessPolicy } from '../../common/access.policy.js';
import { isUniqueViolation } from '../../common/db-errors.js';
import { tenantScope } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { Staff } from '../../common/staff.decorator.js';

const present = (g: SubscriberGroup, subscribers: number) => ({ id: g.id, name: g.name, notes: g.notes, subscribers, createdAt: g.createdAt });

const name = z.string().trim().min(1).max(80);
const notes = z.string().trim().max(500);
export const createGroupSchema = z.object({ tenantId: z.uuid().optional(), name, notes: notes.optional() });
export type CreateGroup = z.infer<typeof createGroupSchema>;
export const updateGroupSchema = z.object({ name, notes: notes.nullable() }).partial().refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdateGroup = z.infer<typeof updateGroupSchema>;
export const listGroupsSchema = z.object({ tenantId: z.uuid().optional() });
export type ListGroups = z.infer<typeof listGroupsSchema>;

@Injectable()
export class SubscriberGroupsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  async create(user: AuthUser, input: CreateGroup) {
    const tenantId = tenantScope(user, input.tenantId);
    try {
      return await this.db.$transaction(async (tx) => {
        const row = await tx.subscriberGroup.create({ data: { tenantId, name: input.name, notes: input.notes ?? null } });
        await this.audit.record({ tenantId, actor: user.id, action: 'subscriber-group.create', entity: 'SubscriberGroup', entityId: row.id, meta: { name: row.name } }, tx);
        return present(row, 0);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new ConflictException(`A group named ${input.name} already exists`);
      throw e;
    }
  }

  /** Every group with its head count; for a reseller, the count is of their own customers. */
  async list(user: AuthUser, q: ListGroups) {
    const tenantId = tenantScope(user, q.tenantId);
    const [groups, counts] = await Promise.all([
      this.db.subscriberGroup.findMany({ where: { tenantId }, orderBy: { name: 'asc' } }),
      this.db.subscriber.groupBy({ by: ['groupId'], where: { tenantId, groupId: { not: null }, ...(user.resellerId && user.role === 'RESELLER' ? { resellerId: user.resellerId } : {}) }, _count: { _all: true } }),
    ]);
    const n = new Map(counts.map((c) => [c.groupId, c._count._all]));
    return groups.map((g) => present(g, n.get(g.id) ?? 0));
  }

  private async find(user: AuthUser, id: string) {
    const g = await this.db.subscriberGroup.findFirst({ where: { id, ...(user.role === 'SUPER_ADMIN' ? {} : { tenantId: user.tenantId ?? '' }) } });
    if (!g) throw new NotFoundException('Group not found');
    return g;
  }

  async update(user: AuthUser, id: string, changes: UpdateGroup) {
    const g = await this.find(user, id);
    try {
      const row = await this.db.$transaction(async (tx) => {
        const updated = await tx.subscriberGroup.update({ where: { id }, data: changes });
        await this.audit.record({ tenantId: g.tenantId, actor: user.id, action: 'subscriber-group.update', entity: 'SubscriberGroup', entityId: id, meta: { changed: Object.keys(changes) } }, tx);
        return updated;
      });
      return present(row, await this.db.subscriber.count({ where: { groupId: id } }));
    } catch (e) {
      if (isUniqueViolation(e)) throw new ConflictException(`A group named ${changes.name} already exists`);
      throw e;
    }
  }

  /** Deleting a group leaves its subscribers in place, with no group. */
  async remove(user: AuthUser, id: string) {
    const g = await this.find(user, id);
    const released = await this.db.$transaction(async (tx) => {
      const { count } = await tx.subscriber.updateMany({ where: { groupId: id }, data: { groupId: null } });
      await tx.subscriberGroup.delete({ where: { id } });
      await this.audit.record({ tenantId: g.tenantId, actor: user.id, action: 'subscriber-group.delete', entity: 'SubscriberGroup', entityId: id, meta: { name: g.name, released: count } }, tx);
      return count;
    });
    return { deleted: true, released };
  }
}

const idSchema = z.uuid();

@Controller('subscriber-groups')
export class SubscriberGroupsController {
  constructor(private readonly groups: SubscriberGroupsService) {}

  @Staff('subscribers.setup')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body({ schema: createGroupSchema }) body: CreateGroup) {
    return this.groups.create(user, body);
  }

  @Can(AccessPolicy, 'seller')
  @Get()
  list(@CurrentUser() user: AuthUser, @Query({ schema: listGroupsSchema }) query: ListGroups) {
    return this.groups.list(user, query);
  }

  @Staff('subscribers.setup')
  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: updateGroupSchema }) body: UpdateGroup) {
    return this.groups.update(user, id, body);
  }

  @Staff('subscribers.setup')
  @Delete(':id')
  @HttpCode(200)
  remove(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.groups.remove(user, id);
  }
}
