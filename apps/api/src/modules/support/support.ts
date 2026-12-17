import { Body, Controller, Delete, Get, Headers, HttpCode, Injectable, Module, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Public } from '@nestjs/authentication';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { SecretBox } from '@app/crypto';
import { notifyTelegram } from '@app/messaging';
import { DatabaseModule, DatabaseService, type Prisma, type SupportMessage, type SupportTicket } from '@app/database';
import { ErrorCode, conflict } from '../../common/api-error.js';
import { pageOf, pageSchema } from '../../common/pagination.js';
import { Staff } from '../../common/staff.decorator.js';
import { tenantScope, tenantWhere } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { CustomerAppModule } from '../customer-app/customer-app.module.js';
import { CustomerAppService } from '../customer-app/customer-app.js';

/** A customer may have this many unanswered-or-open tickets at once, so one account cannot flood the provider. */
export const MAX_OPEN_TICKETS = 5;

const body = z.string().trim().min(1).max(2000);
export const openTicketSchema = z.object({ subject: z.string().trim().min(1).max(120), body });
export type OpenTicket = z.infer<typeof openTicketSchema>;
export const replySchema = z.object({ body });
export type Reply = z.infer<typeof replySchema>;
export const listTicketsSchema = pageSchema.extend({ tenantId: z.uuid().optional(), status: z.enum(['OPEN', 'ANSWERED', 'CLOSED']).optional(), subscriberId: z.uuid().optional() });
export type ListTickets = z.infer<typeof listTicketsSchema>;
export const faqSchema = z.object({ question: z.string().trim().min(1).max(300), answer: z.string().trim().min(1).max(3000), sortOrder: z.number().int().min(0).max(10000).default(0), isActive: z.boolean().default(true) });
export const createFaqSchema = faqSchema.extend({ tenantId: z.uuid().optional() });
export const updateFaqSchema = faqSchema.partial().refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export const listFaqSchema = z.object({ tenantId: z.uuid().optional() });
const idSchema = z.uuid();

const presentMessage = (m: SupportMessage) => ({ id: m.id, author: m.author, body: m.body, createdAt: m.createdAt });
const presentTicket = (t: SupportTicket) => ({ id: t.id, subject: t.subject, status: t.status, createdAt: t.createdAt, lastMessageAt: t.lastMessageAt, closedAt: t.closedAt });
const presentFaq = (f: { id: string; question: string; answer: string; sortOrder: number; isActive: boolean }) => ({ id: f.id, question: f.question, answer: f.answer, sortOrder: f.sortOrder, isActive: f.isActive });

@Injectable()
export class SupportService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  // ---- the customer's side

  async openAsCustomer(sub: { id: string; tenantId: string }, input: OpenTicket) {
    return this.db.$transaction(async (tx) => {
      // Locks the subscriber's row so two requests at once cannot both pass the limit.
      await tx.$queryRaw`SELECT id FROM "Subscriber" WHERE id = ${sub.id}::uuid FOR UPDATE`;
      const open = await tx.supportTicket.count({ where: { subscriberId: sub.id, status: { not: 'CLOSED' } } });
      if (open >= MAX_OPEN_TICKETS) throw conflict(ErrorCode.TOO_MANY_OPEN_TICKETS, `You already have ${MAX_OPEN_TICKETS} open tickets; wait for an answer or close one`);
      const t = await tx.supportTicket.create({ data: { tenantId: sub.tenantId, subscriberId: sub.id, subject: input.subject, messages: { create: { author: 'SUBSCRIBER', body: input.body } } } });
      return presentTicket(t);
    }).then(async (t) => {
      const who = await this.db.subscriber.findUnique({ where: { id: sub.id }, select: { fullName: true, username: true } });
      const key = process.env.SECRET_ENCRYPTION_KEY;
      // Best effort: Telegram being down never fails the ticket.
      void notifyTelegram(this.db, sub.tenantId, 'ticket', `New support ticket: ${t.subject}\n${who?.fullName ?? ''} (${who?.username ?? ''})`, { box: key ? new SecretBox(key) : null });
      return t;
    });
  }

  async listForCustomer(sub: { id: string }, q: { limit: number; cursor?: string }) {
    const rows = await this.db.supportTicket.findMany({ where: { subscriberId: sub.id }, orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }], take: q.limit + 1, ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}) });
    const page = pageOf(rows, q.limit);
    return { items: page.items.map(presentTicket), nextCursor: page.nextCursor };
  }

  async readForCustomer(sub: { id: string }, id: string) {
    const t = await this.db.supportTicket.findFirst({ where: { id, subscriberId: sub.id }, include: { messages: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } } });
    if (!t) throw new NotFoundException('Ticket not found');
    return { ...presentTicket(t), messages: t.messages.map(presentMessage) };
  }

  async replyAsCustomer(sub: { id: string }, id: string, input: Reply) {
    const t = await this.db.supportTicket.findFirst({ where: { id, subscriberId: sub.id } });
    if (!t) throw new NotFoundException('Ticket not found');
    if (t.status === 'CLOSED') throw conflict(ErrorCode.TICKET_CLOSED, 'This ticket is closed; open a new one');
    await this.db.$transaction([
      this.db.supportMessage.create({ data: { ticketId: id, author: 'SUBSCRIBER', body: input.body } }),
      this.db.supportTicket.update({ where: { id }, data: { status: 'OPEN', lastMessageAt: new Date() } }),
    ]);
    return this.readForCustomer(sub, id);
  }

  async closeAsCustomer(sub: { id: string }, id: string) {
    const { count } = await this.db.supportTicket.updateMany({ where: { id, subscriberId: sub.id, status: { not: 'CLOSED' } }, data: { status: 'CLOSED', closedAt: new Date() } });
    if (count === 0) {
      if (!(await this.db.supportTicket.findFirst({ where: { id, subscriberId: sub.id }, select: { id: true } }))) throw new NotFoundException('Ticket not found');
    }
    return this.readForCustomer(sub, id);
  }

  async faqForCustomer(sub: { tenantId: string }) {
    const rows = await this.db.faq.findMany({ where: { tenantId: sub.tenantId, isActive: true }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] });
    return rows.map(presentFaq);
  }

  // ---- the provider's side

  /** Tickets waiting for staff first (OPEN), then by latest activity. */
  async list(user: AuthUser, q: ListTickets) {
    const where: Prisma.SupportTicketWhereInput = { ...tenantWhere(user, q.tenantId), ...(q.status ? { status: q.status } : {}), ...(q.subscriberId ? { subscriberId: q.subscriberId } : {}) };
    const rows = await this.db.supportTicket.findMany({ where, orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }], take: q.limit + 1, ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}) });
    const page = pageOf(rows, q.limit);
    const subs = await this.db.subscriber.findMany({ where: { id: { in: [...new Set(page.items.map((t) => t.subscriberId))] } }, select: { id: true, username: true, fullName: true, phone: true } });
    const byId = new Map(subs.map((s) => [s.id, s]));
    const openCount = await this.db.supportTicket.count({ where: { ...tenantWhere(user, q.tenantId), status: 'OPEN' } });
    return { items: page.items.map((t) => ({ ...presentTicket(t), subscriberId: t.subscriberId, subscriber: byId.get(t.subscriberId) ?? null })), nextCursor: page.nextCursor, openCount };
  }

  private async findForStaff(user: AuthUser, id: string) {
    const t = await this.db.supportTicket.findFirst({ where: { id, ...tenantWhere(user) } });
    if (!t) throw new NotFoundException('Ticket not found');
    return t;
  }

  async read(user: AuthUser, id: string) {
    const t = await this.findForStaff(user, id);
    const [messages, sub] = await Promise.all([
      this.db.supportMessage.findMany({ where: { ticketId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      this.db.subscriber.findUnique({ where: { id: t.subscriberId }, select: { id: true, username: true, fullName: true, phone: true } }),
    ]);
    return { ...presentTicket(t), subscriberId: t.subscriberId, subscriber: sub, messages: messages.map(presentMessage) };
  }

  async reply(user: AuthUser, id: string, input: Reply) {
    const t = await this.findForStaff(user, id);
    if (t.status === 'CLOSED') throw conflict(ErrorCode.TICKET_CLOSED, 'This ticket is closed; reopen it to answer');
    await this.db.$transaction(async (tx) => {
      await tx.supportMessage.create({ data: { ticketId: id, author: 'STAFF', authorId: user.id, body: input.body } });
      await tx.supportTicket.update({ where: { id }, data: { status: 'ANSWERED', lastMessageAt: new Date() } });
      await this.audit.record({ tenantId: t.tenantId, actor: user.id, action: 'ticket.reply', entity: 'SupportTicket', entityId: id }, tx);
    });
    return this.read(user, id);
  }

  async close(user: AuthUser, id: string) {
    const t = await this.findForStaff(user, id);
    await this.db.$transaction(async (tx) => {
      await tx.supportTicket.update({ where: { id }, data: { status: 'CLOSED', closedAt: t.closedAt ?? new Date() } });
      await this.audit.record({ tenantId: t.tenantId, actor: user.id, action: 'ticket.close', entity: 'SupportTicket', entityId: id }, tx);
    });
    return this.read(user, id);
  }

  async reopen(user: AuthUser, id: string) {
    const t = await this.findForStaff(user, id);
    await this.db.$transaction(async (tx) => {
      await tx.supportTicket.update({ where: { id }, data: { status: 'OPEN', closedAt: null, lastMessageAt: new Date() } });
      await this.audit.record({ tenantId: t.tenantId, actor: user.id, action: 'ticket.reopen', entity: 'SupportTicket', entityId: id }, tx);
    });
    return this.read(user, id);
  }

  async listFaq(user: AuthUser, tenantId?: string) {
    const rows = await this.db.faq.findMany({ where: { tenantId: tenantScope(user, tenantId) }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] });
    return rows.map(presentFaq);
  }

  async createFaq(user: AuthUser, input: z.infer<typeof createFaqSchema>) {
    const tenantId = tenantScope(user, input.tenantId);
    return this.db.$transaction(async (tx) => {
      const row = await tx.faq.create({ data: { tenantId, question: input.question, answer: input.answer, sortOrder: input.sortOrder, isActive: input.isActive } });
      await this.audit.record({ tenantId, actor: user.id, action: 'faq.create', entity: 'Faq', entityId: row.id }, tx);
      return presentFaq(row);
    });
  }

  async updateFaq(user: AuthUser, id: string, input: z.infer<typeof updateFaqSchema>) {
    const existing = await this.db.faq.findFirst({ where: { id, ...tenantWhere(user) } });
    if (!existing) throw new NotFoundException('Question not found');
    return this.db.$transaction(async (tx) => {
      const row = await tx.faq.update({ where: { id }, data: input });
      await this.audit.record({ tenantId: existing.tenantId, actor: user.id, action: 'faq.update', entity: 'Faq', entityId: id, meta: { changed: Object.keys(input) } }, tx);
      return presentFaq(row);
    });
  }

  async deleteFaq(user: AuthUser, id: string) {
    const existing = await this.db.faq.findFirst({ where: { id, ...tenantWhere(user) } });
    if (!existing) throw new NotFoundException('Question not found');
    await this.db.$transaction(async (tx) => {
      await tx.faq.delete({ where: { id } });
      await this.audit.record({ tenantId: existing.tenantId, actor: user.id, action: 'faq.delete', entity: 'Faq', entityId: id }, tx);
    });
    return { deleted: true };
  }
}

@Controller()
export class SupportController {
  constructor(
    private readonly support: SupportService,
    private readonly app: CustomerAppService,
  ) {}

  // ---- customer app

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('app/tickets')
  async open(@Headers('authorization') auth: string | undefined, @Body({ schema: openTicketSchema }) input: OpenTicket) {
    return this.support.openAsCustomer((await this.app.session(auth)).sub, input);
  }

  @Public()
  @Get('app/tickets')
  async mine(@Headers('authorization') auth: string | undefined, @Query({ schema: pageSchema }) q: z.infer<typeof pageSchema>) {
    return this.support.listForCustomer((await this.app.session(auth)).sub, q);
  }

  @Public()
  @Get('app/tickets/:id')
  async mineOne(@Headers('authorization') auth: string | undefined, @Param('id', { schema: idSchema }) id: string) {
    return this.support.readForCustomer((await this.app.session(auth)).sub, id);
  }

  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('app/tickets/:id/reply')
  @HttpCode(200)
  async mineReply(@Headers('authorization') auth: string | undefined, @Param('id', { schema: idSchema }) id: string, @Body({ schema: replySchema }) input: Reply) {
    return this.support.replyAsCustomer((await this.app.session(auth)).sub, id, input);
  }

  @Public()
  @Post('app/tickets/:id/close')
  @HttpCode(200)
  async mineClose(@Headers('authorization') auth: string | undefined, @Param('id', { schema: idSchema }) id: string) {
    return this.support.closeAsCustomer((await this.app.session(auth)).sub, id);
  }

  @Public()
  @Get('app/faq')
  async faq(@Headers('authorization') auth?: string) {
    return this.support.faqForCustomer((await this.app.session(auth)).sub);
  }

  // ---- the provider's staff

  @Staff('support.manage')
  @Get('support/tickets')
  list(@CurrentUser() user: AuthUser, @Query({ schema: listTicketsSchema }) q: ListTickets) {
    return this.support.list(user, q);
  }

  @Staff('support.manage')
  @Get('support/tickets/:id')
  read(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.support.read(user, id);
  }

  @Staff('support.manage')
  @Post('support/tickets/:id/reply')
  @HttpCode(200)
  reply(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: replySchema }) input: Reply) {
    return this.support.reply(user, id, input);
  }

  @Staff('support.manage')
  @Post('support/tickets/:id/close')
  @HttpCode(200)
  close(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.support.close(user, id);
  }

  @Staff('support.manage')
  @Post('support/tickets/:id/reopen')
  @HttpCode(200)
  reopen(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.support.reopen(user, id);
  }

  @Staff('support.manage')
  @Get('faq')
  listFaq(@CurrentUser() user: AuthUser, @Query({ schema: listFaqSchema }) q: z.infer<typeof listFaqSchema>) {
    return this.support.listFaq(user, q.tenantId);
  }

  @Staff('support.manage')
  @Post('faq')
  createFaq(@CurrentUser() user: AuthUser, @Body({ schema: createFaqSchema }) input: z.infer<typeof createFaqSchema>) {
    return this.support.createFaq(user, input);
  }

  @Staff('support.manage')
  @Patch('faq/:id')
  updateFaq(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: updateFaqSchema }) input: z.infer<typeof updateFaqSchema>) {
    return this.support.updateFaq(user, id, input);
  }

  @Staff('support.manage')
  @Delete('faq/:id')
  deleteFaq(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.support.deleteFaq(user, id);
  }
}

@Module({ imports: [DatabaseModule, CustomerAppModule], controllers: [SupportController], providers: [SupportService] })
export class SupportModule {}
