import { Body, Controller, Delete, Get, Injectable, Module, NotFoundException, Param, Patch, Post } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { DatabaseModule, DatabaseService, type PlatformNotice } from '@app/database';
import { AccessPolicy } from '../../common/access.policy.js';
import { Owner } from '../../common/owner.decorator.js';
import { AuditService } from '../audit/audit.service.js';
import { AuditModule } from '../audit/audit.module.js';
import type { AuthUser } from '../auth/auth-user.js';

const text = z.string().trim().min(1);
export const createNoticeSchema = z
  .object({ title: text.max(120), body: text.max(1500), startsAt: z.coerce.date().optional(), endsAt: z.coerce.date().optional(), isActive: z.boolean().default(true) })
  .refine((v) => !v.startsAt || !v.endsAt || v.endsAt > v.startsAt, { path: ['endsAt'], message: 'endsAt must be after startsAt' });
export type CreateNotice = z.infer<typeof createNoticeSchema>;
export const updateNoticeSchema = z
  .object({ title: text.max(120), body: text.max(1500), startsAt: z.coerce.date().nullable(), endsAt: z.coerce.date().nullable(), isActive: z.boolean() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update')
  .refine((v) => !v.startsAt || !v.endsAt || v.endsAt > v.startsAt, { path: ['endsAt'], message: 'endsAt must be after startsAt' });
export type UpdateNotice = z.infer<typeof updateNoticeSchema>;
const idSchema = z.uuid();

export const presentNotice = (n: PlatformNotice, now = new Date()) => ({
  id: n.id,
  title: n.title,
  body: n.body,
  startsAt: n.startsAt,
  endsAt: n.endsAt,
  isActive: n.isActive,
  /** Showing now: switched on and inside its dates. */
  live: n.isActive && (!n.startsAt || n.startsAt <= now) && (!n.endsAt || n.endsAt > now),
  createdAt: n.createdAt,
});

@Injectable()
export class NoticesService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  /** What every signed-in user sees: the notices showing now, newest first. */
  async live() {
    const now = new Date();
    const rows = await this.db.platformNotice.findMany({ where: { isActive: true, AND: [{ OR: [{ startsAt: null }, { startsAt: { lte: now } }] }, { OR: [{ endsAt: null }, { endsAt: { gt: now } }] }] }, orderBy: { createdAt: 'desc' }, take: 20 });
    return rows.map((n) => presentNotice(n, now));
  }

  async listAll() {
    return (await this.db.platformNotice.findMany({ orderBy: { createdAt: 'desc' }, take: 200 })).map((n) => presentNotice(n));
  }

  async create(user: AuthUser, input: CreateNotice) {
    const row = await this.db.platformNotice.create({ data: { title: input.title, body: input.body, startsAt: input.startsAt ?? null, endsAt: input.endsAt ?? null, isActive: input.isActive, createdBy: user.id } });
    await this.audit.record({ tenantId: null, actor: user.id, action: 'notice.create', entity: 'PlatformNotice', entityId: row.id });
    return presentNotice(row);
  }

  async update(user: AuthUser, id: string, input: UpdateNotice) {
    if (!(await this.db.platformNotice.findUnique({ where: { id }, select: { id: true } }))) throw new NotFoundException('Notice not found');
    const row = await this.db.platformNotice.update({ where: { id }, data: input });
    await this.audit.record({ tenantId: null, actor: user.id, action: 'notice.update', entity: 'PlatformNotice', entityId: id, meta: { changed: Object.keys(input) } });
    return presentNotice(row);
  }

  async remove(user: AuthUser, id: string) {
    const { count } = await this.db.platformNotice.deleteMany({ where: { id } });
    if (count === 0) throw new NotFoundException('Notice not found');
    await this.audit.record({ tenantId: null, actor: user.id, action: 'notice.delete', entity: 'PlatformNotice', entityId: id });
    return { deleted: true };
  }
}

@Controller()
export class NoticesController {
  constructor(private readonly notices: NoticesService) {}

  @Can(AccessPolicy, 'seller')
  @Get('notices')
  live() {
    return this.notices.live();
  }

  @Owner()
  @Get('platform/notices')
  all() {
    return this.notices.listAll();
  }

  @Owner()
  @Post('platform/notices')
  create(@CurrentUser() user: AuthUser, @Body({ schema: createNoticeSchema }) body: CreateNotice) {
    return this.notices.create(user, body);
  }

  @Owner()
  @Patch('platform/notices/:id')
  update(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: updateNoticeSchema }) body: UpdateNotice) {
    return this.notices.update(user, id, body);
  }

  @Owner()
  @Delete('platform/notices/:id')
  remove(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.notices.remove(user, id);
  }
}

@Module({ imports: [DatabaseModule, AuditModule], controllers: [NoticesController], providers: [NoticesService] })
export class NoticesModule {}
