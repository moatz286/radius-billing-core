import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService, type Prisma, type Voucher } from '@app/database';
import { blockVouchers, createVoucherBatch, enqueueDisconnects, unblockVouchers } from '@app/radius';
import { pageOf } from '../../common/pagination.js';
import { resellerScope, tenantScope } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { PlansService } from '../plans/plans.service.js';
import type { CreateBatch, ListVouchers } from './vouchers.schemas.js';

export function presentVoucher(v: Voucher) {
  return {
    id: v.id,
    code: v.username,
    planId: v.planId,
    batchId: v.batchId,
    resellerId: v.resellerId,
    status: v.status,
    soldAt: v.soldAt,
    activatedAt: v.activatedAt,
    expiresAt: v.expiresAt,
    createdAt: v.createdAt,
  };
}

@Injectable()
export class VouchersService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly plans: PlansService,
  ) {}

  /**
   * Generates stock. An admin creates it free of charge (optionally assigned to a
   * reseller); a reseller buying stock is a sale, handled by the wallet.
   */
  async createBatch(user: AuthUser, input: CreateBatch) {
    if (user.role === 'RESELLER') throw new BadRequestException('Resellers buy vouchers through a sale');
    const tenantId = tenantScope(user, input.tenantId);
    const plan = await this.plans.find({ ...user, role: user.role }, input.planId);
    if (plan.tenantId !== tenantId) throw new NotFoundException('Plan not found');
    if (!plan.isActive) throw new BadRequestException('This plan is not active');
    if (input.resellerId) {
      const reseller = await this.db.reseller.findFirst({ where: { id: input.resellerId, tenantId, isActive: true } });
      if (!reseller) throw new NotFoundException('Reseller not found');
    }

    return this.db.$transaction(async (tx) => {
      const batch = await tx.voucherBatch.create({
        data: {
          tenantId,
          resellerId: input.resellerId ?? null,
          planId: plan.id,
          quantity: input.quantity,
          layout: input.layout,
          status: 'GENERATING',
          createdBy: user.id,
        },
      });
      const codes = await createVoucherBatch(tx, {
        tenantId,
        planId: plan.id,
        radiusGroup: plan.radiusGroup,
        batchId: batch.id,
        resellerId: input.resellerId ?? null,
        quantity: input.quantity,
        length: input.length,
        prefix: input.prefix,
      });
      const ready = await tx.voucherBatch.update({ where: { id: batch.id }, data: { status: 'READY' } });
      await this.audit.record(
        { tenantId, actor: user.id, action: 'voucher-batch.create', entity: 'VoucherBatch', entityId: batch.id, meta: { quantity: input.quantity, planId: plan.id } },
        tx,
      );
      return { id: ready.id, planId: ready.planId, resellerId: ready.resellerId, quantity: ready.quantity, layout: ready.layout, status: ready.status, codes };
    });
  }

  async list(user: AuthUser, q: ListVouchers) {
    const where = this.visibleTo(user, q.tenantId);
    if (q.status) where.status = q.status;
    if (q.batchId) where.batchId = q.batchId;
    if (q.planId) where.planId = q.planId;
    if (q.q) where.username = { startsWith: q.q };
    if (q.resellerId && user.role !== 'RESELLER') where.resellerId = q.resellerId;
    const rows = await this.db.voucher.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const page = pageOf(rows, q.limit);
    return { items: page.items.map(presentVoucher), nextCursor: page.nextCursor };
  }

  async get(user: AuthUser, code: string) {
    const v = await this.db.voucher.findFirst({ where: { ...this.visibleTo(user), username: code } });
    if (!v) throw new NotFoundException('Voucher not found');
    const usage = await this.db.voucherUsage.findUnique({ where: { username: code } });
    return {
      ...presentVoucher(v),
      usage: { octets: Number(usage?.closedOctets ?? 0n), seconds: usage?.closedSeconds ?? 0, lastSessionAt: usage?.lastSessionAt ?? null },
    };
  }

  /** Refuses logins with this voucher. A session already online stays until it is disconnected. */
  async disable(user: AuthUser, code: string) {
    const v = await this.findForAdmin(user, code);
    return this.db.$transaction(async (tx) => {
      // Conditional, so two admins (or a job expiring it) cannot both win.
      const { count } = await tx.voucher.updateMany({
        where: { id: v.id, status: { in: ['UNUSED', 'ACTIVE'] } },
        data: { status: 'DISABLED' },
      });
      if (count === 0) throw new ConflictException(`A ${v.status.toLowerCase()} voucher cannot be disabled`);
      await blockVouchers(tx, [v.username]);
      await enqueueDisconnects(tx, [v.username], 'voucher-disabled', user.id);
      await this.audit.record({ tenantId: v.tenantId, actor: user.id, action: 'voucher.disable', entity: 'Voucher', entityId: v.id, meta: { code: v.username, was: v.status } }, tx);
      return presentVoucher({ ...v, status: 'DISABLED' });
    });
  }

  async enable(user: AuthUser, code: string) {
    const v = await this.findForAdmin(user, code);
    const restored = v.activatedAt ? 'ACTIVE' : 'UNUSED';
    return this.db.$transaction(async (tx) => {
      const { count } = await tx.voucher.updateMany({ where: { id: v.id, status: 'DISABLED' }, data: { status: restored } });
      if (count === 0) throw new ConflictException('Only a disabled voucher can be enabled');
      await unblockVouchers(tx, [v.username]);
      await this.audit.record({ tenantId: v.tenantId, actor: user.id, action: 'voucher.enable', entity: 'Voucher', entityId: v.id, meta: { code: v.username } }, tx);
      return presentVoucher({ ...v, status: restored });
    });
  }

  private async findForAdmin(user: AuthUser, code: string): Promise<Voucher> {
    const v = await this.db.voucher.findFirst({ where: { ...this.visibleTo(user), username: code } });
    if (!v) throw new NotFoundException('Voucher not found');
    return v;
  }

  /** Every voucher query starts here: a tenant's, and a reseller's own. */
  private visibleTo(user: AuthUser, requestedTenant?: string): Prisma.VoucherWhereInput {
    const where: Prisma.VoucherWhereInput = {};
    if (user.role === 'SUPER_ADMIN') {
      if (requestedTenant) where.tenantId = requestedTenant;
    } else {
      where.tenantId = tenantScope(user, requestedTenant);
    }
    const reseller = resellerScope(user);
    if (reseller) where.resellerId = reseller;
    return where;
  }
}
