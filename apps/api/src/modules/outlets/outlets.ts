import { Body, ConflictException, Controller, Delete, Get, HttpCode, Injectable, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { DatabaseService, Prisma, type Outlet } from '@app/database';
import { AccessPolicy } from '../../common/access.policy.js';
import { isUniqueViolation } from '../../common/db-errors.js';
import { resellerScope, tenantScope } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';

const D = Prisma.Decimal;
const name = z.string().trim().min(1).max(80);
const text = (max: number) => z.string().trim().max(max);
export const createOutletSchema = z.object({ tenantId: z.uuid().optional(), name, phone: text(30).optional(), address: text(200).optional(), notes: text(500).optional(), resellerId: z.uuid().optional() });
export type CreateOutlet = z.infer<typeof createOutletSchema>;
export const updateOutletSchema = z.object({ name, phone: text(30).nullable(), address: text(200).nullable(), notes: text(500).nullable(), isActive: z.boolean() }).partial().refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdateOutlet = z.infer<typeof updateOutletSchema>;
export const listOutletsSchema = z.object({
  tenantId: z.uuid().optional(),
  resellerId: z.uuid().optional(),
  /** Name, phone or address contains this, ignoring case. */
  q: z.string().trim().min(1).max(60).optional(),
  active: z.stringbool().optional(),
});
export type ListOutlets = z.infer<typeof listOutletsSchema>;
export const assignBatchSchema = z.object({ outletId: z.uuid().nullable() });
export type AssignBatch = z.infer<typeof assignBatchSchema>;

interface StatRow {
  outletId: string;
  batches: number;
  cards: number;
  unused: number;
  used: number;
  refunded: number;
  handed: Prisma.Decimal;
  usedValue: Prisma.Decimal;
}

const present = (o: Outlet, s?: StatRow) => ({
  id: o.id, name: o.name, phone: o.phone, address: o.address, notes: o.notes, resellerId: o.resellerId, isActive: o.isActive, createdAt: o.createdAt,
  stats: {
    batches: s?.batches ?? 0,
    /** Cards handed to the outlet (refunded ones not counted). */
    cards: (s?.cards ?? 0) - (s?.refunded ?? 0),
    /** Not yet used by a customer. */
    unused: s?.unused ?? 0,
    /** Used: logged in at least once. */
    used: s?.used ?? 0,
    /** At the plans' retail prices: all the cards handed over, and those used. */
    handedValue: new D(s?.handed ?? 0).toFixed(2),
    usedValue: new D(s?.usedValue ?? 0).toFixed(2),
  },
});

@Injectable()
export class OutletsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  /** A reseller's outlets are theirs; an admin sees the provider's. */
  private scope(user: AuthUser, tenantId?: string): Prisma.OutletWhereInput {
    const where: Prisma.OutletWhereInput = user.role === 'SUPER_ADMIN' && !tenantId ? {} : { tenantId: tenantScope(user, tenantId) };
    const own = resellerScope(user);
    if (own) where.resellerId = own;
    return where;
  }

  private async find(user: AuthUser, id: string) {
    const o = await this.db.outlet.findFirst({ where: { id, ...this.scope(user) } });
    if (!o) throw new NotFoundException('Outlet not found');
    return o;
  }

  private stats(ids: string[]) {
    if (ids.length === 0) return Promise.resolve([] as StatRow[]);
    return this.db.$queryRaw<StatRow[]>`
      SELECT b."outletId", count(DISTINCT b.id)::int AS batches, count(v.id)::int AS cards,
             count(v.id) FILTER (WHERE v.status = 'UNUSED')::int AS unused,
             count(v.id) FILTER (WHERE v.status IN ('ACTIVE', 'EXPIRED', 'DEPLETED'))::int AS used,
             count(v.id) FILTER (WHERE v.status = 'REFUNDED')::int AS refunded,
             coalesce(sum(p.price) FILTER (WHERE v.status <> 'REFUNDED'), 0) AS handed,
             coalesce(sum(p.price) FILTER (WHERE v.status IN ('ACTIVE', 'EXPIRED', 'DEPLETED')), 0) AS "usedValue"
      FROM "VoucherBatch" b
      JOIN "Voucher" v ON v."batchId" = b.id
      JOIN "Plan" p ON p.id = v."planId"
      WHERE b."outletId" = ANY(${ids}::uuid[])
      GROUP BY b."outletId"`;
  }

  async create(user: AuthUser, input: CreateOutlet) {
    const tenantId = tenantScope(user, input.tenantId);
    const own = resellerScope(user);
    if (own && input.resellerId && input.resellerId !== own) throw new NotFoundException('Reseller not found');
    const resellerId = own ?? input.resellerId ?? null;
    if (resellerId && !(await this.db.reseller.findFirst({ where: { id: resellerId, tenantId }, select: { id: true } }))) throw new NotFoundException('Reseller not found');
    try {
      return await this.db.$transaction(async (tx) => {
        const row = await tx.outlet.create({ data: { tenantId, resellerId, name: input.name, phone: input.phone ?? null, address: input.address ?? null, notes: input.notes ?? null } });
        await this.audit.record({ tenantId, actor: user.id, action: 'outlet.create', entity: 'Outlet', entityId: row.id, meta: { name: row.name } }, tx);
        return present(row);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new ConflictException(`An outlet named ${input.name} already exists`);
      throw e;
    }
  }

  async list(user: AuthUser, q: ListOutlets) {
    const where = this.scope(user, q.tenantId);
    if (q.resellerId && user.role !== 'RESELLER') where.resellerId = q.resellerId;
    if (q.active !== undefined) where.isActive = q.active;
    if (q.q) where.OR = [{ name: { contains: q.q, mode: 'insensitive' } }, { phone: { contains: q.q } }, { address: { contains: q.q, mode: 'insensitive' } }];
    const rows = await this.db.outlet.findMany({ where, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
    const stats = new Map((await this.stats(rows.map((r) => r.id))).map((s) => [s.outletId, s]));
    return rows.map((r) => present(r, stats.get(r.id)));
  }

  /** One outlet, with the batches handed to it (newest first) and how many cards of each were used. */
  async get(user: AuthUser, id: string) {
    const o = await this.find(user, id);
    const [stats, batches] = await Promise.all([
      this.stats([id]),
      this.db.$queryRaw<{ id: string; planId: string; planCode: string; planName: string; quantity: number; createdAt: Date; used: number; unused: number }[]>`
        SELECT b.id, b."planId", p.code AS "planCode", p.name AS "planName", b.quantity, b."createdAt",
               count(v.id) FILTER (WHERE v.status IN ('ACTIVE', 'EXPIRED', 'DEPLETED'))::int AS used,
               count(v.id) FILTER (WHERE v.status = 'UNUSED')::int AS unused
        FROM "VoucherBatch" b JOIN "Plan" p ON p.id = b."planId" LEFT JOIN "Voucher" v ON v."batchId" = b.id
        WHERE b."outletId" = ${id}::uuid GROUP BY b.id, p.id ORDER BY b."createdAt" DESC, b.id DESC LIMIT 100`,
    ]);
    return { ...present(o, stats[0]), batches };
  }

  async update(user: AuthUser, id: string, c: UpdateOutlet) {
    const o = await this.find(user, id);
    try {
      const row = await this.db.$transaction(async (tx) => {
        const updated = await tx.outlet.update({ where: { id }, data: c });
        await this.audit.record({ tenantId: o.tenantId, actor: user.id, action: 'outlet.update', entity: 'Outlet', entityId: id, meta: { changed: Object.keys(c) } }, tx);
        return updated;
      });
      return present(row, (await this.stats([id]))[0]);
    } catch (e) {
      if (isUniqueViolation(e)) throw new ConflictException(`An outlet named ${c.name} already exists`);
      throw e;
    }
  }

  /** The batches stay, no longer attributed to an outlet. */
  async remove(user: AuthUser, id: string) {
    const o = await this.find(user, id);
    const released = await this.db.$transaction(async (tx) => {
      const { count } = await tx.voucherBatch.updateMany({ where: { outletId: id }, data: { outletId: null } });
      await tx.outlet.delete({ where: { id } });
      await this.audit.record({ tenantId: o.tenantId, actor: user.id, action: 'outlet.delete', entity: 'Outlet', entityId: id, meta: { name: o.name, released: count } }, tx);
      return count;
    });
    return { deleted: true, releasedBatches: released };
  }

  /** Hands an existing batch to an outlet of the same owner, or takes it back (null). */
  async assign(user: AuthUser, batchId: string, input: AssignBatch) {
    const own = resellerScope(user);
    const batch = await this.db.voucherBatch.findFirst({ where: { id: batchId, ...(user.role === 'SUPER_ADMIN' ? {} : { tenantId: tenantScope(user) }), ...(own ? { resellerId: own } : {}) } });
    if (!batch) throw new NotFoundException('Batch not found');
    if (input.outletId && !(await this.db.outlet.findFirst({ where: { id: input.outletId, tenantId: batch.tenantId, isActive: true, resellerId: batch.resellerId }, select: { id: true } }))) throw new NotFoundException('Outlet not found');
    await this.db.$transaction(async (tx) => {
      await tx.voucherBatch.update({ where: { id: batchId }, data: { outletId: input.outletId } });
      await this.audit.record({ tenantId: batch.tenantId, actor: user.id, action: 'voucher-batch.outlet', entity: 'VoucherBatch', entityId: batchId, meta: { from: batch.outletId, to: input.outletId } }, tx);
    });
    return { id: batchId, outletId: input.outletId };
  }
}

const idSchema = z.uuid();

@Controller('outlets')
export class OutletsController {
  constructor(private readonly outlets: OutletsService) {}

  @Can(AccessPolicy, 'seller')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body({ schema: createOutletSchema }) body: CreateOutlet) {
    return this.outlets.create(user, body);
  }

  @Can(AccessPolicy, 'seller')
  @Get()
  list(@CurrentUser() user: AuthUser, @Query({ schema: listOutletsSchema }) query: ListOutlets) {
    return this.outlets.list(user, query);
  }

  @Can(AccessPolicy, 'seller')
  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.outlets.get(user, id);
  }

  @Can(AccessPolicy, 'seller')
  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: updateOutletSchema }) body: UpdateOutlet) {
    return this.outlets.update(user, id, body);
  }

  @Can(AccessPolicy, 'seller')
  @Delete(':id')
  @HttpCode(200)
  remove(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.outlets.remove(user, id);
  }
}

@Controller('batches')
export class BatchOutletController {
  constructor(private readonly outlets: OutletsService) {}

  @Can(AccessPolicy, 'seller')
  @Patch(':id/outlet')
  assign(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: assignBatchSchema }) body: AssignBatch) {
    return this.outlets.assign(user, id, body);
  }
}
