import { Body, ConflictException, Controller, Get, Injectable, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { DatabaseService, type AddOn } from '@app/database';
import { AccessPolicy } from '../../common/access.policy.js';
import { isUniqueViolation } from '../../common/db-errors.js';
import { moneySchema } from '../../common/money.js';
import { tenantScope } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { Staff } from '../../common/staff.decorator.js';

export const presentAddOn = (a: AddOn) => ({ id: a.id, code: a.code, name: a.name, price: a.price.toFixed(2), extraMiB: a.extraMiB, extraSeconds: a.extraSeconds, isActive: a.isActive });

const fields = {
  code: z.string().trim().min(2).max(32).regex(/^[A-Za-z0-9_-]+$/, 'Letters, digits, - and _ only'),
  name: z.string().trim().min(1).max(120),
  price: moneySchema,
  extraMiB: z.number().int().min(1).max(100_000_000).nullable(),
  extraSeconds: z.number().int().min(60).max(100_000_000).nullable(),
  isActive: z.boolean(),
};
export const createAddOnSchema = z
  .object({ tenantId: z.uuid().optional(), code: fields.code, name: fields.name, price: fields.price, extraMiB: fields.extraMiB.default(null), extraSeconds: fields.extraSeconds.default(null) })
  .refine((v) => v.extraMiB !== null || v.extraSeconds !== null, { path: ['extraMiB'], message: 'Give extraMiB or extraSeconds' });
export type CreateAddOn = z.infer<typeof createAddOnSchema>;
export const updateAddOnSchema = z
  .object({ name: fields.name, price: fields.price, extraMiB: fields.extraMiB, extraSeconds: fields.extraSeconds, isActive: fields.isActive })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdateAddOn = z.infer<typeof updateAddOnSchema>;
export const listAddOnsSchema = z.object({ tenantId: z.uuid().optional(), active: z.stringbool().optional() });
export type ListAddOns = z.infer<typeof listAddOnsSchema>;

@Injectable()
export class AddOnsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  async create(user: AuthUser, input: CreateAddOn) {
    const tenantId = tenantScope(user, input.tenantId);
    try {
      return await this.db.$transaction(async (tx) => {
        const row = await tx.addOn.create({ data: { tenantId, code: input.code, name: input.name, price: input.price, extraMiB: input.extraMiB, extraSeconds: input.extraSeconds } });
        await this.audit.record({ tenantId, actor: user.id, action: 'addon.create', entity: 'AddOn', entityId: row.id, meta: { code: row.code } }, tx);
        return presentAddOn(row);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new ConflictException(`An add-on with code ${input.code} already exists`);
      throw e;
    }
  }

  async list(user: AuthUser, q: ListAddOns) {
    const rows = await this.db.addOn.findMany({
      where: { tenantId: tenantScope(user, q.tenantId), ...(user.role === 'RESELLER' ? { isActive: true } : q.active === undefined ? {} : { isActive: q.active }) },
      orderBy: [{ price: 'asc' }, { code: 'asc' }],
    });
    return rows.map(presentAddOn);
  }

  async update(user: AuthUser, id: string, changes: UpdateAddOn) {
    const existing = await this.db.addOn.findFirst({ where: { id, ...(user.role === 'SUPER_ADMIN' ? {} : { tenantId: user.tenantId ?? '' }) } });
    if (!existing) throw new NotFoundException('Add-on not found');
    const next = { extraMiB: changes.extraMiB !== undefined ? changes.extraMiB : existing.extraMiB, extraSeconds: changes.extraSeconds !== undefined ? changes.extraSeconds : existing.extraSeconds };
    if (next.extraMiB === null && next.extraSeconds === null) throw new ConflictException('An add-on must give data or time');
    const row = await this.db.$transaction(async (tx) => {
      const updated = await tx.addOn.update({ where: { id }, data: changes });
      await this.audit.record({ tenantId: existing.tenantId, actor: user.id, action: 'addon.update', entity: 'AddOn', entityId: id, meta: { changed: Object.keys(changes) } }, tx);
      return updated;
    });
    return presentAddOn(row);
  }
}

const idSchema = z.uuid();

@Controller('addons')
export class AddOnsController {
  constructor(private readonly addons: AddOnsService) {}

  @Staff('subscribers.setup')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body({ schema: createAddOnSchema }) body: CreateAddOn) {
    return this.addons.create(user, body);
  }

  @Can(AccessPolicy, 'seller')
  @Get()
  list(@CurrentUser() user: AuthUser, @Query({ schema: listAddOnsSchema }) query: ListAddOns) {
    return this.addons.list(user, query);
  }

  @Staff('subscribers.setup')
  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: updateAddOnSchema }) body: UpdateAddOn) {
    return this.addons.update(user, id, body);
  }
}
