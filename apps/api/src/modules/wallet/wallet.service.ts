import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DatabaseService, type Prisma, type Transaction } from '@app/database';
import { createVoucherBatch, deprovisionVouchers } from '@app/radius';
import { isUniqueViolation } from '../../common/db-errors.js';
import { Decimal, fmt, saleTotal } from '../../common/money.js';
import { pageOf } from '../../common/pagination.js';
import { resellerScope, tenantScope } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { PlansService } from '../plans/plans.service.js';
import { ResellersService, presentReseller } from '../resellers/resellers.service.js';
import type { Adjust, ListTransactions, Sale } from './wallet.schemas.js';

export function presentTransaction(t: Transaction) {
  return {
    id: t.id,
    type: t.type,
    status: t.status,
    amount: fmt(t.amount),
    balanceAfter: fmt(t.balanceAfter),
    resellerId: t.resellerId,
    batchId: t.batchId,
    meta: t.meta,
    createdAt: t.createdAt,
  };
}

/** 402: the sale would take the reseller past their credit limit. */
class InsufficientFundsException extends HttpException {
  constructor(available: string) {
    super({ statusCode: 402, error: 'Payment Required', message: 'Insufficient balance', available }, 402);
  }
}

@Injectable()
export class WalletService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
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
   * A reseller buys vouchers. Atomic: the wallet is debited, the vouchers exist
   * and are loginable, and the ledger row is written, or none of it happens. The
   * same Idempotency-Key returns the original sale instead of charging again.
   */
  async sell(user: AuthUser, input: Sale, key: string) {
    const resellerId = resellerScope(user);
    if (!resellerId) throw new ForbiddenException('Only a reseller sells from a wallet');
    const idempotencyKey = `sale:${resellerId}:${key}`;

    const replay = await this.replaySale(idempotencyKey, input);
    if (replay) return replay;

    const plan = await this.plans.find(user, input.planId); // 404 for another tenant's or an inactive plan
    try {
      return await this.db.$transaction(async (tx) => {
        const reseller = await tx.reseller.findFirstOrThrow({ where: { id: resellerId, isActive: true } });
        const total = saleTotal(plan.price, input.quantity, reseller.discountPct);

        // One atomic UPDATE takes the row lock; the table's CHECK constraint is
        // the final word on the credit limit, whatever races.
        const [{ balance }] = await tx.$queryRaw<{ balance: Decimal }[]>`
          UPDATE "Reseller" SET balance = balance - ${total}
          WHERE id = ${resellerId}::uuid RETURNING balance`;

        const batch = await tx.voucherBatch.create({
          data: { tenantId: plan.tenantId, resellerId, planId: plan.id, quantity: input.quantity, layout: input.layout, status: 'GENERATING', createdBy: user.id },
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
            amount: total.negated(),
            balanceAfter: balance,
            batchId: batch.id,
            idempotencyKey,
            meta: { planId: plan.id, planCode: plan.code, quantity: input.quantity, unitPrice: plan.price.toFixed(2), discountPct: reseller.discountPct.toFixed(2) },
          },
        });
        await this.audit.record({ tenantId: plan.tenantId, actor: user.id, action: 'sale.create', entity: 'Transaction', entityId: sale.id, meta: { quantity: input.quantity, total: total.toFixed(2) } }, tx);
        return { transactionId: sale.id, batchId: batch.id, total: total.toFixed(2), balance: fmt(balance), layout: input.layout, plan: { id: plan.id, code: plan.code, name: plan.name, price: plan.price.toFixed(2) }, codes };
      });
    } catch (e) {
      if (String((e as Error)?.message).includes('reseller_balance_within_credit')) {
        const r = await this.db.reseller.findUnique({ where: { id: resellerId } });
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

  /** An earlier sale with this key, as it was answered, or null. A different request under the same key is refused. */
  private async replaySale(idempotencyKey: string, input: Sale) {
    const prior = await this.db.transaction.findUnique({ where: { idempotencyKey } });
    if (!prior) return null;
    const meta = prior.meta as { planId?: string; quantity?: number } | null;
    if (meta?.planId !== input.planId || meta?.quantity !== input.quantity) {
      throw new ConflictException('This Idempotency-Key was already used for a different sale');
    }
    const batch = prior.batchId ? await this.db.voucherBatch.findUnique({ where: { id: prior.batchId } }) : null;
    const codes = prior.batchId ? (await this.db.voucher.findMany({ where: { batchId: prior.batchId }, select: { username: true }, orderBy: { username: 'asc' } })).map((v) => v.username) : [];
    const plan = await this.db.plan.findUnique({ where: { id: input.planId } });
    return {
      transactionId: prior.id,
      batchId: prior.batchId,
      total: prior.amount.negated().toFixed(2),
      balance: fmt(prior.balanceAfter),
      layout: batch?.layout ?? 'T80',
      plan: plan ? { id: plan.id, code: plan.code, name: plan.name, price: plan.price.toFixed(2) } : null,
      codes,
      replayed: true,
    };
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
          data: { tenantId: reseller.tenantId, resellerId, type: 'ADJUSTMENT', status: 'SUCCEEDED', amount, balanceAfter: balance, idempotencyKey, meta: { reason: input.reason, by: user.id } },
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
        throw new ConflictException('This Idempotency-Key was already used for a different adjustment');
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
    if (!sale || !sale.batchId || !sale.resellerId) throw new NotFoundException('Sale not found');
    try {
      return await this.db.$transaction(async (tx) => {
        const vouchers = await tx.voucher.findMany({ where: { batchId: sale.batchId! }, select: { id: true, username: true, status: true } });
        if (vouchers.some((v) => v.status !== 'UNUSED')) throw new ConflictException('Some of these vouchers are already in use; they cannot be refunded');
        const refund = sale.amount.negated();
        const [{ balance }] = await tx.$queryRaw<{ balance: Decimal }[]>`
          UPDATE "Reseller" SET balance = balance + ${refund}
          WHERE id = ${sale.resellerId!}::uuid RETURNING balance`;
        const row = await tx.transaction.create({
          data: { tenantId: sale.tenantId, resellerId: sale.resellerId, type: 'REFUND', status: 'SUCCEEDED', amount: refund, balanceAfter: balance, batchId: sale.batchId, idempotencyKey: `refund:${sale.id}`, meta: { refundOf: sale.id, by: user.id } },
        });
        await tx.voucher.updateMany({ where: { batchId: sale.batchId!, status: 'UNUSED' }, data: { status: 'REFUNDED' } });
        await deprovisionVouchers(tx, vouchers.map((v) => v.username));
        await this.audit.record({ tenantId: sale.tenantId, actor: user.id, action: 'sale.refund', entity: 'Transaction', entityId: sale.id, meta: { refund: row.id, amount: refund.toFixed(2) } }, tx);
        return presentTransaction(row);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new ConflictException('This sale was already refunded');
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
