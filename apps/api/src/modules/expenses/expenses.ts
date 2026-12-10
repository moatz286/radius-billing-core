import { Body, Controller, Delete, Get, Injectable, Module, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { z } from 'zod';
import { DatabaseModule, DatabaseService, Prisma, type Expense } from '@app/database';
import { dayParam, khartoumToday } from '../../common/khartoum.js';
import { moneySchema } from '../../common/money.js';
import { pageOf, pageSchema } from '../../common/pagination.js';
import { Staff } from '../../common/staff.decorator.js';
import { tenantScope, tenantWhere } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';

export const presentExpense = (e: Expense) => ({ id: e.id, category: e.category, amount: e.amount.toFixed(2), note: e.note, spentOn: e.spentOn.toISOString().slice(0, 10), createdBy: e.createdBy, createdAt: e.createdAt });

const amount = moneySchema.refine((v) => Number(v) > 0, 'The amount must be more than zero');
const category = z.string().trim().min(1).max(40);
const note = z.string().trim().max(500);
export const createExpenseSchema = z.object({ tenantId: z.uuid().optional(), category, amount, note: note.optional(), spentOn: dayParam.optional() });
export type CreateExpense = z.infer<typeof createExpenseSchema>;
export const updateExpenseSchema = z
  .object({ category, amount, note: note.nullable(), spentOn: dayParam })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdateExpense = z.infer<typeof updateExpenseSchema>;
export const listExpensesSchema = pageSchema.extend({ tenantId: z.uuid().optional(), category: category.optional(), from: dayParam.optional(), to: dayParam.optional() }).refine((v) => !v.from || !v.to || v.from <= v.to, { path: ['to'], message: 'to must not be before from' });
export type ListExpenses = z.infer<typeof listExpensesSchema>;
const idSchema = z.uuid();

const day = (d: string) => new Date(`${d}T00:00:00Z`);

@Injectable()
export class ExpensesService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  async create(user: AuthUser, input: CreateExpense) {
    const tenantId = tenantScope(user, input.tenantId);
    return this.db.$transaction(async (tx) => {
      const row = await tx.expense.create({ data: { tenantId, category: input.category, amount: input.amount, note: input.note || null, spentOn: day(input.spentOn ?? khartoumToday()), createdBy: user.id } });
      await this.audit.record({ tenantId, actor: user.id, action: 'expense.create', entity: 'Expense', entityId: row.id, meta: { category: row.category, amount: row.amount.toFixed(2) } }, tx);
      return presentExpense(row);
    });
  }

  /** Newest first, with the total of everything that matches the filters (not only this page). */
  async list(user: AuthUser, q: ListExpenses) {
    const where: Prisma.ExpenseWhereInput = { tenantId: tenantScope(user, q.tenantId), ...(q.category ? { category: q.category } : {}), ...(q.from || q.to ? { spentOn: { ...(q.from ? { gte: day(q.from) } : {}), ...(q.to ? { lte: day(q.to) } : {}) } } : {}) };
    const [rows, sum] = await Promise.all([
      this.db.expense.findMany({ where, orderBy: [{ spentOn: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }], take: q.limit + 1, ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}) }),
      this.db.expense.aggregate({ where, _sum: { amount: true } }),
    ]);
    const page = pageOf(rows, q.limit);
    return { items: page.items.map(presentExpense), nextCursor: page.nextCursor, total: (sum._sum.amount ?? new Prisma.Decimal(0)).toFixed(2) };
  }

  async update(user: AuthUser, id: string, changes: UpdateExpense) {
    const existing = await this.db.expense.findFirst({ where: { id, ...tenantWhere(user) } });
    if (!existing) throw new NotFoundException('Expense not found');
    const { spentOn, ...rest } = changes;
    return this.db.$transaction(async (tx) => {
      const row = await tx.expense.update({ where: { id }, data: { ...rest, ...(spentOn ? { spentOn: day(spentOn) } : {}) } });
      await this.audit.record({ tenantId: existing.tenantId, actor: user.id, action: 'expense.update', entity: 'Expense', entityId: id, meta: { changed: Object.keys(changes), amountBefore: existing.amount.toFixed(2) } }, tx);
      return presentExpense(row);
    });
  }

  async remove(user: AuthUser, id: string) {
    const existing = await this.db.expense.findFirst({ where: { id, ...tenantWhere(user) } });
    if (!existing) throw new NotFoundException('Expense not found');
    await this.db.$transaction(async (tx) => {
      await tx.expense.delete({ where: { id } });
      await this.audit.record({ tenantId: existing.tenantId, actor: user.id, action: 'expense.delete', entity: 'Expense', entityId: id, meta: { category: existing.category, amount: existing.amount.toFixed(2), spentOn: existing.spentOn.toISOString().slice(0, 10) } }, tx);
    });
    return { deleted: true };
  }
}

@Controller('expenses')
export class ExpensesController {
  constructor(private readonly expenses: ExpensesService) {}

  @Staff('expenses.manage')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body({ schema: createExpenseSchema }) body: CreateExpense) {
    return this.expenses.create(user, body);
  }

  @Staff('expenses.manage')
  @Get()
  list(@CurrentUser() user: AuthUser, @Query({ schema: listExpensesSchema }) query: ListExpenses) {
    return this.expenses.list(user, query);
  }

  @Staff('expenses.manage')
  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: updateExpenseSchema }) body: UpdateExpense) {
    return this.expenses.update(user, id, body);
  }

  @Staff('expenses.manage')
  @Delete(':id')
  remove(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.expenses.remove(user, id);
  }
}

@Module({ imports: [DatabaseModule], controllers: [ExpensesController], providers: [ExpensesService] })
export class ExpensesModule {}
