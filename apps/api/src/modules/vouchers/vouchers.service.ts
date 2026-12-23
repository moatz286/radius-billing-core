import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService, Prisma, type Voucher } from '@app/database';
import { blockVouchers, createVoucherBatch, provisionVouchers, deprovisionVouchers, enqueueDisconnects, unblockVouchers } from '@app/radius';
import { ErrorCode, conflict } from '../../common/api-error.js';
import { pageOf } from '../../common/pagination.js';
import { resellerScope, tenantScope, tenantWhere } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { PlansService } from '../plans/plans.service.js';
import { CSV_BOM, csvRow } from '../../common/csv.js';
import { formatKhartoum } from '../../common/khartoum.js';
import type { AddCards, AddData, ListBatches, CreateBatch, DeleteVouchers, ImportBatch, ExportVouchers, ListVouchers } from './vouchers.schemas.js';
import { TenantLimitsService } from '../tenant-limits/tenant-limits.js';

const EXPORT_PAGE = 1000;

export interface VoucherNames {
  plans: Map<string, { code: string; name: string }>;
  resellers: Map<string, string>;
}

export function presentVoucher(v: Voucher, names?: VoucherNames) {
  return {
    id: v.id,
    code: v.username,
    planId: v.planId,
    planCode: names?.plans.get(v.planId)?.code ?? null,
    planName: names?.plans.get(v.planId)?.name ?? null,
    batchId: v.batchId,
    resellerId: v.resellerId,
    resellerName: v.resellerId ? (names?.resellers.get(v.resellerId) ?? null) : null,
    status: v.status,
    deletedAt: v.deletedAt,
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
    private readonly limits: TenantLimitsService,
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
    await this.limits.assertRoom(tenantId, 'cardsPerMonth', input.quantity);
    if (input.resellerId) {
      const reseller = await this.db.reseller.findFirst({ where: { id: input.resellerId, tenantId, isActive: true } });
      if (!reseller) throw new NotFoundException('Reseller not found');
    }

    if (input.outletId && !(await this.db.outlet.findFirst({ where: { id: input.outletId, tenantId, isActive: true, resellerId: input.resellerId ?? null }, select: { id: true } }))) throw new NotFoundException('Outlet not found');

    return this.db.$transaction(async (tx) => {
      const batch = await tx.voucherBatch.create({
        data: {
          tenantId,
          resellerId: input.resellerId ?? null,
          outletId: input.outletId ?? null,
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
      return { id: ready.id, planId: ready.planId, resellerId: ready.resellerId, quantity: ready.quantity, outletId: ready.outletId, layout: ready.layout, status: ready.status, codes };
    });
  }

  /**
   * Brings in cards made elsewhere, keeping their codes. A code that is not 4 to 32 letters or digits, is listed twice, or is already
   * a card or a subscriber's login is skipped with its reason; the rest become one READY batch of UNUSED cards.
   */
  async importBatch(user: AuthUser, input: ImportBatch) {
    if (user.role === 'RESELLER') throw new BadRequestException('Resellers cannot import cards');
    const tenantId = tenantScope(user, input.tenantId);
    const plan = await this.plans.find({ ...user, role: user.role }, input.planId);
    if (plan.tenantId !== tenantId) throw new NotFoundException('Plan not found');
    if (!plan.isActive) throw new BadRequestException('This plan is not active');
    if (input.resellerId && !(await this.db.reseller.findFirst({ where: { id: input.resellerId, tenantId, isActive: true } }))) throw new NotFoundException('Reseller not found');
    if (input.outletId && !(await this.db.outlet.findFirst({ where: { id: input.outletId, tenantId, isActive: true, resellerId: input.resellerId ?? null }, select: { id: true } }))) throw new NotFoundException('Outlet not found');

    const skipped: { code: string; reason: 'invalid' | 'duplicate' | 'exists' }[] = [];
    const seen = new Set<string>();
    const wanted: string[] = [];
    for (const raw of input.codes) {
      const code = raw.toUpperCase();
      if (!/^[A-Z0-9]{4,32}$/.test(code)) skipped.push({ code: raw, reason: 'invalid' });
      else if (seen.has(code)) skipped.push({ code, reason: 'duplicate' });
      else {
        seen.add(code);
        wanted.push(code);
      }
    }
    const lower = wanted.map((c) => c.toLowerCase());
    const [cards, subs, logins] = await Promise.all([
      this.db.voucher.findMany({ where: { username: { in: wanted } }, select: { username: true } }),
      this.db.subscriber.findMany({ where: { username: { in: lower } }, select: { username: true } }),
      this.db.radcheck.findMany({ where: { username: { in: [...wanted, ...lower] } }, select: { username: true } }),
    ]);
    const taken = new Set([...cards, ...subs, ...logins].map((r) => r.username.toUpperCase()));
    const fresh = wanted.filter((c) => {
      if (taken.has(c)) skipped.push({ code: c, reason: 'exists' });
      return !taken.has(c);
    });
    if (fresh.length === 0) return { id: null, imported: 0, skipped };
    await this.limits.assertRoom(tenantId, 'cardsPerMonth', fresh.length);

    return this.db.$transaction(async (tx) => {
      const batch = await tx.voucherBatch.create({ data: { tenantId, resellerId: input.resellerId ?? null, outletId: input.outletId ?? null, planId: plan.id, quantity: fresh.length, layout: input.layout, status: 'READY', createdBy: user.id } });
      await tx.voucher.createMany({ data: fresh.map((username) => ({ tenantId, planId: plan.id, batchId: batch.id, resellerId: input.resellerId ?? null, username })) });
      await provisionVouchers(tx, fresh, plan.radiusGroup);
      await this.audit.record({ tenantId, actor: user.id, action: 'voucher-batch.import', entity: 'VoucherBatch', entityId: batch.id, meta: { imported: fresh.length, skipped: skipped.length, planId: plan.id } }, tx);
      return { id: batch.id, imported: fresh.length, skipped };
    });
  }

  /** The filters the list and the export share. */
  private filtersFor(user: AuthUser, q: ExportVouchers): Prisma.VoucherWhereInput {
    const where = this.visibleTo(user, q.tenantId);
    if (q.view === 'deleted') where.deletedAt = { not: null };
    else where.deletedAt = null;
    if (q.view === 'sold') where.soldAt = { not: null };
    if (q.view === 'expired') where.status = { in: ['EXPIRED', 'DEPLETED'] };
    if (q.status) where.status = q.status;
    if (q.batchId) where.batchId = q.batchId;
    if (q.planId) where.planId = q.planId;
    if (q.q) where.username = { startsWith: q.q };
    if (q.resellerId && user.role !== 'RESELLER') where.resellerId = q.resellerId;
    return where;
  }

  async list(user: AuthUser, q: ListVouchers) {
    const where = this.filtersFor(user, q);
    const rows = await this.db.voucher.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const page = pageOf(rows, q.limit);
    const names = await this.namesFor(page.items);
    return { items: page.items.map((v) => presentVoucher(v, names)), nextCursor: page.nextCursor };
  }

  /**
   * The same vouchers as the list, as a CSV: one header row and one row per voucher, read from the database a
   * page at a time so any number of rows is sent without being held in memory. Dates are Khartoum time.
   */
  async *exportCsv(user: AuthUser, q: ExportVouchers): AsyncGenerator<string> {
    const where = this.filtersFor(user, q);
    yield CSV_BOM + csvRow(['Code', 'Status', 'Plan code', 'Plan', 'Reseller', 'Batch', 'Sold at', 'Activated at', 'Expires at', 'Created at']);
    let cursor: string | undefined;
    for (;;) {
      const rows = await this.db.voucher.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: EXPORT_PAGE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (rows.length === 0) return;
      const names = await this.namesFor(rows);
      let out = '';
      for (const v of rows) {
        out += csvRow([
          v.username,
          v.status,
          names.plans.get(v.planId)?.code,
          names.plans.get(v.planId)?.name,
          v.resellerId ? names.resellers.get(v.resellerId) : '',
          v.batchId,
          formatKhartoum(v.soldAt),
          formatKhartoum(v.activatedAt),
          formatKhartoum(v.expiresAt),
          formatKhartoum(v.createdAt),
        ]);
      }
      yield out;
      if (rows.length < EXPORT_PAGE) return;
      cursor = rows[rows.length - 1]!.id;
    }
  }

  /** Plan and reseller names for a set of vouchers, in two queries, so a client needs no second lookup. */
  private async namesFor(vouchers: Voucher[]): Promise<VoucherNames> {
    const planIds = [...new Set(vouchers.map((v) => v.planId))];
    const resellerIds = [...new Set(vouchers.flatMap((v) => (v.resellerId ? [v.resellerId] : [])))];
    const [plans, resellers] = await Promise.all([
      planIds.length ? this.db.plan.findMany({ where: { id: { in: planIds } }, select: { id: true, code: true, name: true } }) : [],
      resellerIds.length ? this.db.reseller.findMany({ where: { id: { in: resellerIds } }, select: { id: true, name: true } }) : [],
    ]);
    return { plans: new Map(plans.map((p) => [p.id, { code: p.code, name: p.name }])), resellers: new Map(resellers.map((r) => [r.id, r.name])) };
  }

  async get(user: AuthUser, code: string) {
    const v = await this.db.voucher.findFirst({ where: { ...this.visibleTo(user), username: code } });
    if (!v) throw new NotFoundException('Voucher not found');
    const usage = await this.db.voucherUsage.findUnique({ where: { username: code } });
    return {
      ...presentVoucher(v, await this.namesFor([v])),
      usage: { octets: Number(usage?.closedOctets ?? 0n), seconds: usage?.closedSeconds ?? 0, lastSessionAt: usage?.lastSessionAt ?? null },
    };
  }

  /**
   * Replaces a sold card that was never used with a new one: same plan, batch, reseller, sale time and added gigabytes. The old login is
   * removed in the same transaction, so only one of the two ever works, and no sale or money moves. A card is replaced once; asking
   * again returns the card already given. A used card is refused, since a new one would give its data again.
   */
  async reissue(user: AuthUser, code: string) {
    const old = await this.db.voucher.findFirst({ where: { ...this.visibleTo(user), username: code } });
    if (!old) throw new NotFoundException('Voucher not found');
    const plan = await this.db.plan.findUniqueOrThrow({ where: { id: old.planId } });
    return this.db.$transaction(async (tx) => {
      // The row lock makes a second request wait, then find the replacement.
      await tx.$queryRaw`SELECT id FROM "Voucher" WHERE id = ${old.id}::uuid FOR UPDATE`;
      const v = await tx.voucher.findUniqueOrThrow({ where: { id: old.id } });
      if (v.replacedById) {
        const given = await tx.voucher.findUniqueOrThrow({ where: { id: v.replacedById } });
        return { ...presentVoucher(given, await this.namesFor([given])), replaces: v.username, replayed: true };
      }
      const usage = await tx.voucherUsage.findUnique({ where: { username: v.username } });
      const [{ used }] = await tx.$queryRaw<{ used: boolean }[]>`SELECT EXISTS (SELECT 1 FROM radacct WHERE username = ${v.username}) AS used`;
      const refuse = (why: string) => conflict(ErrorCode.VOUCHER_NOT_REISSUABLE, why);
      if (v.deletedAt) throw refuse('This card was deleted');
      if (!v.soldAt) throw refuse('This card was never sold; sell another one instead');
      if (used || v.activatedAt || (v.status !== 'UNUSED' && v.status !== 'DISABLED')) throw refuse('This card was already used or refunded; sell a new one instead');
      const [fresh] = await createVoucherBatch(tx, { tenantId: v.tenantId, planId: v.planId, radiusGroup: plan.radiusGroup, batchId: v.batchId, resellerId: v.resellerId, quantity: 1, soldAt: v.soldAt });
      if (usage) await tx.voucherUsage.update({ where: { username: fresh! }, data: { closedOctets: usage.closedOctets, closedSeconds: usage.closedSeconds } });
      const given = await tx.voucher.findUniqueOrThrow({ where: { username: fresh! } });
      await tx.voucher.update({ where: { id: v.id }, data: { status: 'DISABLED', deletedAt: new Date(), deletedBy: user.id, replacedById: given.id } });
      await deprovisionVouchers(tx, [v.username]);
      await enqueueDisconnects(tx, [v.username], 'voucher-reissued', user.id);
      await this.audit.record({ tenantId: v.tenantId, actor: user.id, action: 'voucher.reissue', entity: 'Voucher', entityId: v.id, meta: { from: v.username, to: given.username } }, tx);
      return { ...presentVoucher(given, await this.namesFor([given])), replaces: v.username, replayed: false };
    });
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
      return presentVoucher({ ...v, status: 'DISABLED' }, await this.namesFor([v]));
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
      return presentVoucher({ ...v, status: restored }, await this.namesFor([v]));
    });
  }

  /**
   * Deletes cards: the login goes, the row stays (marked deleted) as the record, and the usage history is kept. Only cards that are
   * finished (expired, used up, refunded) or never handed out (unused or disabled with no sale) can go; a live or sold card is skipped
   * with a reason. At most 5000 per call when deleting every expired card: `more` says there are others.
   */
  async remove(user: AuthUser, input: DeleteVouchers) {
    const where = this.visibleTo(user, input.tenantId);
    where.deletedAt = null;
    const LIMIT = 5000;
    let rows: Voucher[];
    let more = false;
    const missing: string[] = [];
    if (input.codes) {
      const codes = [...new Set(input.codes)];
      rows = await this.db.voucher.findMany({ where: { ...where, username: { in: codes } } });
      const found = new Set(rows.map((r) => r.username));
      missing.push(...codes.filter((c) => !found.has(c)));
    } else if (input.lettered) {
      // Cards made before codes were numbers only. Prisma has no pattern filter, so the ids come from SQL; the delete rules below are unchanged.
      const tenants = typeof where.tenantId === 'string' ? [where.tenantId] : ((where.tenantId as { in: string[] } | undefined)?.in ?? []);
      const reseller = typeof where.resellerId === 'string' ? where.resellerId : null;
      const ids = tenants.length === 0 ? [] : await this.db.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Voucher"
        WHERE "tenantId" IN (${Prisma.join(tenants)}) AND "deletedAt" IS NULL AND username ~ '[^0-9]'
          ${reseller ? Prisma.sql`AND "resellerId" = ${reseller}::uuid` : Prisma.empty}
        ORDER BY id LIMIT ${LIMIT + 1}`;
      more = ids.length > LIMIT;
      rows = ids.length === 0 ? [] : await this.db.voucher.findMany({ where: { ...where, id: { in: ids.slice(0, LIMIT).map((r) => r.id) } } });
    } else {
      const cutoff = input.olderThanDays === undefined ? null : new Date(Date.now() - input.olderThanDays * 86_400_000);
      rows = await this.db.voucher.findMany({ where: { ...where, status: { in: ['EXPIRED', 'DEPLETED'] }, ...(cutoff ? { OR: [{ expiresAt: { lte: cutoff } }, { expiresAt: null }] } : {}) }, orderBy: { id: 'asc' }, take: LIMIT + 1 });
      more = rows.length > LIMIT;
      rows = rows.slice(0, LIMIT);
    }
    const finished = (v: Voucher) => v.status === 'EXPIRED' || v.status === 'DEPLETED' || v.status === 'REFUNDED';
    const never = (v: Voucher) => (v.status === 'UNUSED' || v.status === 'DISABLED') && v.soldAt === null && v.activatedAt === null;
    const ok = rows.filter((v) => finished(v) || never(v));
    const skipped = [
      ...rows.filter((v) => !ok.includes(v)).map((v) => ({ code: v.username, reason: v.status === 'ACTIVE' ? 'in use' : v.soldAt ? 'sold, not used yet' : 'cannot be deleted' })),
      ...missing.map((code) => ({ code, reason: 'not found' })),
    ];
    if (ok.length > 0) {
      await this.db.$transaction(async (tx) => {
        const { count } = await tx.voucher.updateMany({ where: { id: { in: ok.map((v) => v.id) }, deletedAt: null }, data: { deletedAt: new Date(), deletedBy: user.id } });
        await deprovisionVouchers(tx, ok.map((v) => v.username));
        for (const tenantId of new Set(ok.map((v) => v.tenantId))) {
          const mine = ok.filter((v) => v.tenantId === tenantId);
          await this.audit.record({ tenantId, actor: user.id, action: 'voucher.delete', entity: 'Tenant', entityId: tenantId, meta: { count: mine.length, codes: mine.slice(0, 50).map((v) => v.username), mode: input.codes ? 'codes' : input.lettered ? 'lettered' : 'expired', updated: count } }, tx);
        }
      });
    }
    return { deleted: ok.length, skipped, more };
  }

  private async findForAdmin(user: AuthUser, code: string): Promise<Voucher> {
    const v = await this.db.voucher.findFirst({ where: { ...this.visibleTo(user), username: code, deletedAt: null } });
    if (!v) throw new NotFoundException('Voucher not found');
    return v;
  }

  private async findBatch(user: AuthUser, id: string) {
    const own = resellerScope(user);
    const batch = await this.db.voucherBatch.findFirst({ where: { id, ...tenantWhere(user), ...(own ? { resellerId: own } : {}) } });
    if (!batch) throw new NotFoundException('Group not found');
    return batch;
  }

  /** Groups of cards, newest first, each with how many cards are in each state. */
  async listBatches(user: AuthUser, q: ListBatches) {
    const own = resellerScope(user);
    const rows = await this.db.voucherBatch.findMany({
      where: { ...tenantWhere(user, q.tenantId), ...(own ? { resellerId: own } : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const page = pageOf(rows, q.limit);
    const ids = page.items.map((b) => b.id);
    const [byStatus, sold, plans, resellers] = await Promise.all([
      ids.length ? this.db.voucher.groupBy({ by: ['batchId', 'status'], where: { batchId: { in: ids }, deletedAt: null }, _count: { _all: true } }) : [],
      ids.length ? this.db.voucher.groupBy({ by: ['batchId'], where: { batchId: { in: ids }, deletedAt: null, soldAt: { not: null } }, _count: { _all: true } }) : [],
      this.db.plan.findMany({ where: { id: { in: [...new Set(page.items.map((b) => b.planId))] } }, select: { id: true, code: true, name: true, dataMiB: true } }),
      this.db.reseller.findMany({ where: { id: { in: [...new Set(page.items.flatMap((b) => (b.resellerId ? [b.resellerId] : [])))] } }, select: { id: true, name: true } }),
    ]);
    const planOf = new Map(plans.map((p) => [p.id, p]));
    const resellerOf = new Map(resellers.map((r) => [r.id, r.name]));
    return {
      items: page.items.filter((b) => byStatus.some((g) => g.batchId === b.id)).map((b) => {
        const counts: Record<string, number> = {};
        for (const g of byStatus) if (g.batchId === b.id) counts[g.status] = g._count._all;
        const plan = planOf.get(b.planId);
        return {
          id: b.id,
          planId: b.planId,
          planCode: plan?.code ?? null,
          planName: plan?.name ?? null,
          dataMiB: plan?.dataMiB === null || plan?.dataMiB === undefined ? null : Number(plan.dataMiB),
          resellerId: b.resellerId,
          resellerName: b.resellerId ? (resellerOf.get(b.resellerId) ?? null) : null,
          quantity: b.quantity,
          layout: b.layout,
          status: b.status,
          createdAt: b.createdAt,
          counts,
          sold: sold.find((g) => g.batchId === b.id)?._count._all ?? 0,
        };
      }),
      nextCursor: page.nextCursor,
    };
  }

  /** More cards in an existing group: the same plan, reseller and outlet. */
  async addToBatch(user: AuthUser, id: string, input: AddCards) {
    if (user.role === 'RESELLER') throw new BadRequestException('Resellers cannot add cards to a group');
    const batch = await this.findBatch(user, id);
    const plan = await this.db.plan.findUniqueOrThrow({ where: { id: batch.planId } });
    if (!plan.isActive) throw new BadRequestException('This plan is not active');
    await this.limits.assertRoom(batch.tenantId, 'cardsPerMonth', input.quantity);
    return this.db.$transaction(async (tx) => {
      const codes = await createVoucherBatch(tx, { tenantId: batch.tenantId, planId: plan.id, radiusGroup: plan.radiusGroup, batchId: batch.id, resellerId: batch.resellerId, quantity: input.quantity, length: input.length, prefix: input.prefix });
      await tx.voucherBatch.update({ where: { id }, data: { quantity: { increment: codes.length } } });
      await this.audit.record({ tenantId: batch.tenantId, actor: user.id, action: 'voucher-batch.add', entity: 'VoucherBatch', entityId: id, meta: { added: codes.length } }, tx);
      return { id, added: codes.length, codes };
    });
  }

  /**
   * Puts the group's never-sold cards back to brand new: logins rebuilt from scratch (password, plan group, no block, no bound device,
   * no expiry), usage back to zero, extra data removed. A card that is sold, in use, finished, or deleted is left exactly as it is
   * and counted in `skipped`.
   */
  async resetBatch(user: AuthUser, id: string) {
    if (user.role === 'RESELLER') throw new BadRequestException('Resellers cannot reset a group');
    const batch = await this.findBatch(user, id);
    const plan = await this.db.plan.findUniqueOrThrow({ where: { id: batch.planId } });
    return this.db.$transaction(async (tx) => {
      const all = await tx.voucher.findMany({ where: { batchId: id, deletedAt: null }, select: { id: true, username: true, status: true, soldAt: true, activatedAt: true } });
      const fresh = all.filter((v) => (v.status === 'UNUSED' || v.status === 'DISABLED') && v.soldAt === null && v.activatedAt === null);
      const names = fresh.map((v) => v.username);
      if (names.length > 0) {
        await tx.voucher.updateMany({ where: { id: { in: fresh.map((v) => v.id) }, soldAt: null, activatedAt: null }, data: { status: 'UNUSED', boundMac: null, expiresAt: null } });
        await deprovisionVouchers(tx, names);
        await provisionVouchers(tx, names, plan.radiusGroup);
        await tx.$executeRaw`UPDATE voucher_usage SET closed_octets = 0, closed_seconds = 0, last_session_at = NULL WHERE username IN (${Prisma.join(names)})`;
      }
      await this.audit.record({ tenantId: batch.tenantId, actor: user.id, action: 'voucher-batch.reset', entity: 'VoucherBatch', entityId: id, meta: { reset: names.length, skipped: all.length - names.length } }, tx);
      return { id, reset: names.length, skipped: all.length - names.length };
    });
  }

  /**
   * Deletes a group: every card in it that is finished or was never handed out goes (login removed, row kept as the record, usage kept).
   * A card that is sold or in use is never deleted: the group stays with those cards, and `skipped` says how many. When no card is
   * left, the group itself is removed.
   */
  async deleteBatch(user: AuthUser, id: string) {
    if (user.role === 'RESELLER') throw new BadRequestException('Resellers cannot delete a group');
    const batch = await this.findBatch(user, id);
    return this.db.$transaction(async (tx) => {
      const all = await tx.voucher.findMany({ where: { batchId: id, deletedAt: null } });
      const finished = (v: Voucher) => v.status === 'EXPIRED' || v.status === 'DEPLETED' || v.status === 'REFUNDED';
      const never = (v: Voucher) => (v.status === 'UNUSED' || v.status === 'DISABLED') && v.soldAt === null && v.activatedAt === null;
      const ok = all.filter((v) => finished(v) || never(v));
      if (ok.length > 0) {
        await tx.voucher.updateMany({ where: { id: { in: ok.map((v) => v.id) }, deletedAt: null }, data: { deletedAt: new Date(), deletedBy: user.id } });
        await deprovisionVouchers(tx, ok.map((v) => v.username));
      }
      const skipped = all.length - ok.length;
      if (skipped === 0) await tx.voucherBatch.delete({ where: { id } });
      await this.audit.record({ tenantId: batch.tenantId, actor: user.id, action: 'voucher-batch.delete', entity: 'VoucherBatch', entityId: id, meta: { deleted: ok.length, skipped, groupRemoved: skipped === 0 } }, tx);
      return { id, deleted: ok.length, skipped, groupRemoved: skipped === 0 };
    });
  }

  /**
   * Extra gigabytes for the cards nobody has used yet (never activated, whether or not handed out). The card's cap is the plan's; the
   * extra is taken off what it has used, the way a subscriber's add-on is, so a card in use or finished is never changed.
   */
  async addDataToBatch(user: AuthUser, id: string, input: AddData) {
    if (user.role === 'RESELLER') throw new BadRequestException('Resellers cannot add data to a group');
    const batch = await this.findBatch(user, id);
    const plan = await this.db.plan.findUniqueOrThrow({ where: { id: batch.planId } });
    if (plan.dataMiB === null) throw new BadRequestException('This plan has no data limit, so there is nothing to add');
    const bytes = BigInt(input.gigabytes) * 1024n * 1048576n;
    return this.db.$transaction(async (tx) => {
      const eligible = await tx.voucher.findMany({ where: { batchId: id, deletedAt: null, status: 'UNUSED', activatedAt: null }, select: { username: true } });
      const names = eligible.map((v) => v.username);
      if (names.length > 0) await tx.$executeRaw`UPDATE voucher_usage SET closed_octets = closed_octets - ${bytes}::bigint WHERE username IN (${Prisma.join(names)})`;
      const total = await tx.voucher.count({ where: { batchId: id, deletedAt: null } });
      await this.audit.record({ tenantId: batch.tenantId, actor: user.id, action: 'voucher-batch.add-data', entity: 'VoucherBatch', entityId: id, meta: { gigabytes: input.gigabytes, topped: names.length, skipped: total - names.length } }, tx);
      return { id, gigabytes: input.gigabytes, topped: names.length, skipped: total - names.length };
    });
  }

  /** Every voucher query starts here: a tenant's, and a reseller's own. */
  private visibleTo(user: AuthUser, requestedTenant?: string): Prisma.VoucherWhereInput {
    const where: Prisma.VoucherWhereInput = {};
    Object.assign(where, tenantWhere(user, requestedTenant));
    const reseller = resellerScope(user);
    if (reseller) where.resellerId = reseller;
    return where;
  }
}
