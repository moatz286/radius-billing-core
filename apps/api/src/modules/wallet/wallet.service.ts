import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DatabaseService, type Prisma, type Transaction } from '@app/database';
import { createVoucherBatch, deprovisionVouchers } from '@app/radius';
import { CodedHttpException, ErrorCode, conflict } from '../../common/api-error.js';
import { isUniqueViolation } from '../../common/db-errors.js';
import { Decimal, fmt, saleTotal } from '../../common/money.js';
import { pageOf } from '../../common/pagination.js';
import { resellerScope, tenantScope } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { PlansService } from '../plans/plans.service.js';
import { ResellersService, presentReseller } from '../resellers/resellers.service.js';
import type { Adjust, ListTransactions, Sale } from './wallet.schemas.js';
import { TenantLimitsService } from '../tenant-limits/tenant-limits.js';

export function presentTransaction(t: Transaction) {
  return {
    id: t.id,
    type: t.type,
    status: t.status,
    amount: fmt(t.amount),
    balanceAfter: fmt(t.balanceAfter),
    resellerId: t.resellerId,
    batchId: t.batchId,
    createdBy: t.createdBy,
    shiftId: t.shiftId,
    meta: t.meta,
    createdAt: t.createdAt,
  };
}

/** 402: the sale would take the reseller past their credit limit. */
export class InsufficientFundsException extends HttpException {
  constructor(available: string) {
    super({ statusCode: 402, error: 'Payment Required', message: 'Insufficient balance', code: ErrorCode.WALLET_INSUFFICIENT, available }, 402);
  }
}

@Injectable()
export class WalletService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly limits: TenantLimitsService,
    private readonly plans: PlansService,
    private readonly resellers: ResellersService,
  ) {}

  /** The signed-in reseller's wallet with its latest movements. */
  async myWallet(user: AuthUser) {
    const id = resellerScope(user);
    if (!id) throw new BadRequestException('Only a reseller has a wallet');
    const reseller = await this.resellers.find(user, id);
    const recent = await this.db.transaction.findMany({ where: { resellerId: id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 10 });
    return { ...presentReseller(reseller), recent: recent.map(presentTransaction) };
  }

  /**
   * The point of sale. A reseller buys vouchers: the wallet is debited, the vouchers exist and are loginable, and
   * the ledger row is written, or none of it happens. A tenant admin sells straight from the tenant's stock: the
   * same, with no wallet and no debit (the ledger row has no reseller and records the retail price as revenue).
   * Either may take cash: `tender` records what the customer handed over and the change due. The same
   * Idempotency-Key and the same request return the original sale instead of selling again.
   */
  async sell(user: AuthUser, input: Sale, key: string) {
    const resellerId = resellerScope(user);
    const direct = resellerId === null;
    if (direct && user.role !== 'TENANT_ADMIN' && user.role !== 'SUPER_ADMIN') throw new ForbiddenException('Only a reseller or an admin sells');
    const idempotencyKey = direct ? `sale:user:${user.id}:${key}` : `sale:${resellerId}:${key}`;

    const replay = await this.replaySale(idempotencyKey, input);
    if (replay) return replay;

    const plan = await this.plans.find(user, input.planId); // 404 for another tenant's plan, or an inactive one a reseller asks for
    if (direct && !plan.isActive) throw new NotFoundException('Plan not found');
    await this.limits.assertRoom(plan.tenantId, 'cardsPerMonth', input.quantity);
    const retailTotal = plan.price.mul(input.quantity);
    const tender = this.tenderFor(input, retailTotal);
    if (input.outletId && !(await this.db.outlet.findFirst({ where: { id: input.outletId, tenantId: plan.tenantId, isActive: true, resellerId }, select: { id: true } }))) throw new NotFoundException('Outlet not found');

    try {
      return await this.db.$transaction(async (tx) => {
        // The cashier's open shift, held in share mode so closing it waits for this sale and the sale is
        // never linked to a shift that has just closed.
        const [openShift] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Shift" WHERE "userId" = ${user.id}::uuid AND "closedAt" IS NULL FOR SHARE`;
        let balance: Decimal | null = null;
        let total = new Decimal(0);
        let discountPct = new Decimal(0);
        if (resellerId) {
          const reseller = await tx.reseller.findFirstOrThrow({ where: { id: resellerId, isActive: true } });
          discountPct = reseller.discountPct;
          total = saleTotal(plan.price, input.quantity, discountPct);
          // One atomic UPDATE takes the row lock; the table's CHECK constraint is
          // the final word on the credit limit, whatever races.
          [{ balance }] = await tx.$queryRaw<{ balance: Decimal }[]>`
            UPDATE "Reseller" SET balance = balance - ${total}
            WHERE id = ${resellerId}::uuid RETURNING balance`;
        }

        const batch = await tx.voucherBatch.create({
          data: { tenantId: plan.tenantId, resellerId, planId: plan.id, quantity: input.quantity, layout: input.layout, outletId: input.outletId ?? null, status: 'GENERATING', createdBy: user.id },
        });
        const codes = await createVoucherBatch(tx, {
          tenantId: plan.tenantId,
          planId: plan.id,
          radiusGroup: plan.radiusGroup,
          batchId: batch.id,
          resellerId,
          quantity: input.quantity,
          soldAt: new Date(),
        });
        await tx.voucherBatch.update({ where: { id: batch.id }, data: { status: 'READY' } });
        const sale = await tx.transaction.create({
          data: {
            tenantId: plan.tenantId,
            resellerId,
            type: 'VOUCHER_SALE',
            status: 'SUCCEEDED',
            // A reseller's sale is the wallet debit; an admin's is the retail price, so reports count it as revenue.
            amount: (resellerId ? total : retailTotal).negated(),
            balanceAfter: balance,
            batchId: batch.id,
            idempotencyKey,
            createdBy: user.id,
            shiftId: openShift?.id ?? null,
            meta: {
              planId: plan.id,
              planCode: plan.code,
              quantity: input.quantity,
              outletId: input.outletId ?? null,
              unitPrice: plan.price.toFixed(2),
              discountPct: discountPct.toFixed(2),
              retailTotal: retailTotal.toFixed(2),
              walletCost: total.toFixed(2),
              direct,
              ...(tender && { tender }),
            },
          },
        });
        await this.audit.record({ tenantId: plan.tenantId, actor: user.id, action: 'sale.create', entity: 'Transaction', entityId: sale.id, meta: { quantity: input.quantity, total: total.toFixed(2), retailTotal: retailTotal.toFixed(2), direct } }, tx);
        return this.presentSale(sale, { codes, layout: input.layout, plan });
      });
    } catch (e) {
      if (String((e as Error)?.message).includes('reseller_balance_within_credit')) {
        const r = await this.db.reseller.findUnique({ where: { id: resellerId! } });
        throw new InsufficientFundsException(r ? fmt(r.balance.plus(r.creditLimit))! : '0.00');
      }
      // The same key arrived twice at once: the other request won, so return its sale.
      if (isUniqueViolation(e)) {
        const replayed = await this.replaySale(idempotencyKey, input);
        if (replayed) return replayed;
      }
      throw e;
    }
  }

  /** What the customer handed over and the change due, or null when the sale took no tender. */
  private tenderFor(input: Sale, retailTotal: Decimal): { method: 'CASH'; received: string; change: string } | null {
    if (!input.tender) return null;
    const received = new Decimal(input.tender.received);
    if (received.lt(retailTotal)) {
      throw new CodedHttpException(HttpStatus.BAD_REQUEST, ErrorCode.TENDER_TOO_LOW, 'The cash received is less than the price', { retailTotal: retailTotal.toFixed(2), received: received.toFixed(2) });
    }
    return { method: input.tender.method, received: received.toFixed(2), change: received.minus(retailTotal).toFixed(2) };
  }

  private presentSale(sale: Transaction, extra: { codes: string[]; layout: string; plan: { id: string; code: string; name: string; price: Decimal } | null }) {
    const m = (sale.meta ?? {}) as { retailTotal?: string; walletCost?: string; tender?: { method: string; received: string; change: string } };
    return {
      transactionId: sale.id,
      batchId: sale.batchId,
      /** What was taken from the wallet: 0.00 for an admin's direct sale. */
      total: m.walletCost ?? sale.amount.negated().toFixed(2),
      /** Price x quantity, before any reseller discount. */
      retailTotal: m.retailTotal ?? sale.amount.negated().toFixed(2),
      tender: m.tender ?? null,
      balance: fmt(sale.balanceAfter),
      layout: extra.layout,
      plan: extra.plan ? { id: extra.plan.id, code: extra.plan.code, name: extra.plan.name, price: extra.plan.price.toFixed(2) } : null,
      // Sorted, so a retried sale hands back the same list in the same order.
      codes: [...extra.codes].sort(),
      shiftId: sale.shiftId,
    };
  }

  /** An earlier sale with this key, as it was answered, or null. A different request under the same key is refused. */
  private async replaySale(idempotencyKey: string, input: Sale) {
    const prior = await this.db.transaction.findUnique({ where: { idempotencyKey } });
    if (!prior) return null;
    const meta = prior.meta as { planId?: string; quantity?: number; outletId?: string | null; tender?: { method: string; received: string } } | null;
    const sameTender = (meta?.tender?.method ?? null) === (input.tender?.method ?? null) && (meta?.tender ? new Decimal(meta.tender.received).equals(input.tender?.received ?? -1) : !input.tender);
    if (meta?.planId !== input.planId || meta?.quantity !== input.quantity || (meta?.outletId ?? null) !== (input.outletId ?? null) || !sameTender) {
      throw conflict(ErrorCode.IDEMPOTENCY_KEY_REUSED, 'This Idempotency-Key was already used for a different sale');
    }
    const batch = prior.batchId ? await this.db.voucherBatch.findUnique({ where: { id: prior.batchId } }) : null;
    const codes = prior.batchId ? (await this.db.voucher.findMany({ where: { batchId: prior.batchId }, select: { username: true }, orderBy: { username: 'asc' } })).map((v) => v.username) : [];
    const plan = await this.db.plan.findUnique({ where: { id: input.planId } });
    return { ...this.presentSale(prior, { codes, layout: batch?.layout ?? 'T80', plan }), replayed: true };
  }

  /** An admin credits or debits a reseller by hand, with a reason. */
  async adjust(user: AuthUser, resellerId: string, input: Adjust, key: string) {
    this.resellers.assertAdmin(user);
    const reseller = await this.resellers.find(user, resellerId);
    const amount = new Decimal(input.amount);
    const idempotencyKey = `adjust:${resellerId}:${key}`;
    try {
      return await this.db.$transaction(async (tx) => {
        const [{ balance }] = await tx.$queryRaw<{ balance: Decimal }[]>`
          UPDATE "Reseller" SET balance = balance + ${amount}
          WHERE id = ${resellerId}::uuid RETURNING balance`;
        const row = await tx.transaction.create({
          data: { tenantId: reseller.tenantId, resellerId, type: 'ADJUSTMENT', status: 'SUCCEEDED', amount, balanceAfter: balance, idempotencyKey, createdBy: user.id, meta: { reason: input.reason, by: user.id } },
        });
        await this.audit.record({ tenantId: reseller.tenantId, actor: user.id, action: 'wallet.adjust', entity: 'Transaction', entityId: row.id, meta: { amount: amount.toFixed(2), reason: input.reason } }, tx);
        return presentTransaction(row);
      });
    } catch (e) {
      if (String((e as Error)?.message).includes('reseller_balance_within_credit')) {
        throw new InsufficientFundsException(fmt(reseller.balance.plus(reseller.creditLimit))!);
      }
      if (isUniqueViolation(e)) {
        const prior = await this.db.transaction.findUnique({ where: { idempotencyKey } });
        if (prior && prior.amount.equals(amount)) return presentTransaction(prior);
        throw conflict(ErrorCode.IDEMPOTENCY_KEY_REUSED, 'This Idempotency-Key was already used for a different adjustment');
      }
      throw e;
    }
  }

  /**
   * Takes back a sale whose vouchers are all still unused: the money returns to
   * the wallet and the vouchers stop working. The ledger is append-only, so this
   * is a new REFUND row, and one sale can be refunded once.
   */
  async refundSale(user: AuthUser, saleId: string) {
    this.resellers.assertAdmin(user);
    const sale = await this.db.transaction.findFirst({
      where: { id: saleId, type: 'VOUCHER_SALE', ...(user.role === 'SUPER_ADMIN' ? {} : { tenantId: user.tenantId ?? '' }) },
    });
    if (!sale || !sale.batchId) throw new NotFoundException('Sale not found');
    try {
      return await this.db.$transaction(async (tx) => {
        // Checked first: once refunded the vouchers are REFUNDED, which would otherwise read as "in use".
        if (await tx.transaction.findUnique({ where: { idempotencyKey: `refund:${sale.id}` }, select: { id: true } })) {
          throw conflict(ErrorCode.SALE_ALREADY_REFUNDED, 'This sale was already refunded');
        }
        const vouchers = await tx.voucher.findMany({ where: { batchId: sale.batchId! }, select: { id: true, username: true, status: true } });
        if (vouchers.some((v) => v.status !== 'UNUSED')) throw conflict(ErrorCode.REFUND_VOUCHERS_IN_USE, 'Some of these vouchers are already in use; they cannot be refunded');
        const refund = sale.amount.negated();
        // A reseller's sale returns money to the wallet; an admin's direct sale had no wallet to return it to.
        let balance: Decimal | null = null;
        if (sale.resellerId) {
          [{ balance }] = await tx.$queryRaw<{ balance: Decimal }[]>`
            UPDATE "Reseller" SET balance = balance + ${refund}
            WHERE id = ${sale.resellerId}::uuid RETURNING balance`;
        }
        const saleMeta = (sale.meta ?? {}) as { retailTotal?: string };
        const row = await tx.transaction.create({
          data: {
            tenantId: sale.tenantId,
            resellerId: sale.resellerId,
            type: 'REFUND',
            status: 'SUCCEEDED',
            amount: refund,
            balanceAfter: balance,
            batchId: sale.batchId,
            idempotencyKey: `refund:${sale.id}`,
            createdBy: user.id,
            shiftId: sale.shiftId, // counted against the shift that made the sale
            meta: { refundOf: sale.id, by: user.id, retailRefunded: saleMeta.retailTotal ?? refund.toFixed(2) },
          },
        });
        await tx.voucher.updateMany({ where: { batchId: sale.batchId!, status: 'UNUSED' }, data: { status: 'REFUNDED' } });
        await deprovisionVouchers(tx, vouchers.map((v) => v.username));
        await this.audit.record({ tenantId: sale.tenantId, actor: user.id, action: 'sale.refund', entity: 'Transaction', entityId: sale.id, meta: { refund: row.id, amount: refund.toFixed(2) } }, tx);
        return presentTransaction(row);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict(ErrorCode.SALE_ALREADY_REFUNDED, 'This sale was already refunded');
      throw e;
    }
  }

  async listTransactions(user: AuthUser, q: ListTransactions) {
    const where: Prisma.TransactionWhereInput = {};
    if (user.role === 'SUPER_ADMIN') {
      if (q.tenantId) where.tenantId = q.tenantId;
    } else {
      where.tenantId = tenantScope(user, q.tenantId);
    }
    const own = resellerScope(user);
    if (own) where.resellerId = own;
    else if (q.resellerId) where.resellerId = q.resellerId;
    if (q.type) where.type = q.type;
    if (q.userId) {
      // A cashier's own rows are already all a reseller can see; only an admin looks across users.
      if (own && q.userId !== user.id) throw new ForbiddenException('You can only filter by yourself');
      where.createdBy = q.userId;
    }
    const rows = await this.db.transaction.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    });
    const page = pageOf(rows, q.limit);
    return { items: page.items.map(presentTransaction), nextCursor: page.nextCursor };
  }
}
