import type { Response } from 'express';
import { Body, ConflictException, Controller, Delete, Get, Header, HttpCode, Injectable, NotFoundException, Param, Patch, Post, Query, Res, StreamableFile } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { z } from 'zod';
import { DatabaseService, Prisma, type CardDesign } from '@app/database';
import { AccessPolicy } from '../../common/access.policy.js';
import { isUniqueViolation } from '../../common/db-errors.js';
import { resellerScope, tenantScope, tenantWhere } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { renderCardsPdf } from './card-pdf.js';
import { designConfigSchema, LAYOUTS, renderCards, type DesignConfig, type Layout } from './card-render.js';
import { loadEnv } from '../../config/env.js';
import { Staff } from '../../common/staff.decorator.js';

const present = (d: CardDesign) => ({ id: d.id, name: d.name, layout: d.layout, config: designConfigSchema.parse(d.config), isDefault: d.isDefault, createdAt: d.createdAt, updatedAt: d.updatedAt });

const name = z.string().trim().min(1).max(80);
const layout = z.enum(LAYOUTS);
export const createDesignSchema = z.object({ tenantId: z.uuid().optional(), name, layout: layout.default('A4'), config: designConfigSchema.default(designConfigSchema.parse({})), isDefault: z.boolean().default(false) });
export type CreateDesign = z.infer<typeof createDesignSchema>;
export const updateDesignSchema = z
  .object({ name, layout, config: designConfigSchema, isDefault: z.boolean() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type UpdateDesign = z.infer<typeof updateDesignSchema>;
export const listDesignsSchema = z.object({ tenantId: z.uuid().optional() });
export type ListDesigns = z.infer<typeof listDesignsSchema>;
export const printSchema = z.object({ designId: z.uuid().optional() });
export type PrintQuery = z.infer<typeof printSchema>;

const SAMPLE = { name: 'Sample plan', price: '1000.00', validitySeconds: 30 * 86_400, dataMiB: 10_240n, uptimeSeconds: null, downKbps: 4096, upKbps: 1024 };

@Injectable()
export class CardDesignsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  private scope(user: AuthUser): Prisma.CardDesignWhereInput {
    return tenantWhere(user);
  }

  private async find(user: AuthUser, id: string) {
    const d = await this.db.cardDesign.findFirst({ where: { id, ...this.scope(user) } });
    if (!d) throw new NotFoundException('Design not found');
    return d;
  }

  async create(user: AuthUser, input: CreateDesign) {
    const tenantId = tenantScope(user, input.tenantId);
    try {
      return await this.db.$transaction(async (tx) => {
        if (input.isDefault) await tx.cardDesign.updateMany({ where: { tenantId, isDefault: true }, data: { isDefault: false } });
        const row = await tx.cardDesign.create({ data: { tenantId, name: input.name, layout: input.layout, config: input.config, isDefault: input.isDefault } });
        await this.audit.record({ tenantId, actor: user.id, action: 'card-design.create', entity: 'CardDesign', entityId: row.id, meta: { name: row.name } }, tx);
        return present(row);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new ConflictException(`A design named ${input.name} already exists`);
      throw e;
    }
  }

  /** Sellers read the designs so they can pick one to print with. */
  async list(user: AuthUser, q: ListDesigns) {
    const rows = await this.db.cardDesign.findMany({ where: { tenantId: tenantScope(user, q.tenantId) }, orderBy: [{ isDefault: 'desc' }, { name: 'asc' }] });
    return rows.map(present);
  }

  async get(user: AuthUser, id: string) {
    return present(await this.find(user, id));
  }

  async update(user: AuthUser, id: string, c: UpdateDesign) {
    const d = await this.find(user, id);
    try {
      return await this.db.$transaction(async (tx) => {
        if (c.isDefault) await tx.cardDesign.updateMany({ where: { tenantId: d.tenantId, isDefault: true, id: { not: id } }, data: { isDefault: false } });
        const row = await tx.cardDesign.update({ where: { id }, data: c });
        await this.audit.record({ tenantId: d.tenantId, actor: user.id, action: 'card-design.update', entity: 'CardDesign', entityId: id, meta: { changed: Object.keys(c) } }, tx);
        return present(row);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new ConflictException(`A design named ${c.name} already exists`);
      throw e;
    }
  }

  async remove(user: AuthUser, id: string) {
    const d = await this.find(user, id);
    await this.db.$transaction(async (tx) => {
      await tx.cardDesign.delete({ where: { id } });
      await this.audit.record({ tenantId: d.tenantId, actor: user.id, action: 'card-design.delete', entity: 'CardDesign', entityId: id, meta: { name: d.name } }, tx);
    });
    return { deleted: true };
  }

  /** A page of sample cards, to see a design before using it. */
  async preview(user: AuthUser, id: string): Promise<string> {
    const d = await this.find(user, id);
    const codes = ['4829165037', '7305918246', '6140357298', '9052718463', '2687403915', '5391826740'];
    return renderCards({ layout: d.layout as Layout, config: designConfigSchema.parse(d.config), plan: { ...SAMPLE }, codes, title: `Preview: ${d.name}` });
  }

  /**
   * The cards of a batch as a printable page. The design is the one asked for, else the provider's default, else a plain one; the sheet
   * follows the batch's own layout (A4, or a 58/80 mm roll) unless the design says otherwise.
   */
  async printBatch(user: AuthUser, batchId: string, q: PrintQuery): Promise<string> {
    const b = await this.loadBatch(user, batchId, q);
    return renderCards(b);
  }

  /** The same cards as a downloadable PDF. */
  async printBatchPdf(user: AuthUser, batchId: string, q: PrintQuery): Promise<Uint8Array> {
    return renderCardsPdf(await this.loadBatch(user, batchId, q));
  }

  private async designForPlan(tenantId: string, planId: string) {
    const all = await this.db.cardDesign.findMany({ where: { tenantId }, orderBy: [{ isDefault: 'desc' }, { name: 'asc' }] });
    return all.find((d) => designConfigSchema.safeParse(d.config).data?.forPlanId === planId) ?? all.find((d) => d.isDefault) ?? null;
  }

  private async loadBatch(user: AuthUser, batchId: string, q: PrintQuery) {
    const own = resellerScope(user);
    const batch = await this.db.voucherBatch.findFirst({ where: { id: batchId, ...tenantWhere(user), ...(own ? { resellerId: own } : {}) } });
    if (!batch) throw new NotFoundException('Batch not found');
    // The design asked for; else one made for this plan; else the provider's default; else a plain one.
    const design = q.designId ? await this.db.cardDesign.findFirst({ where: { id: q.designId, tenantId: batch.tenantId } }) : await this.designForPlan(batch.tenantId, batch.planId);
    if (q.designId && !design) throw new NotFoundException('Design not found');
    const [plan, vouchers] = await Promise.all([
      this.db.plan.findUniqueOrThrow({ where: { id: batch.planId } }),
      this.db.voucher.findMany({ where: { batchId, replacedById: null }, select: { username: true }, orderBy: { username: 'asc' } }),
    ]);
    const config: DesignConfig = designConfigSchema.parse(design?.config ?? {});
    const tenant = await this.db.tenant.findUniqueOrThrow({ where: { id: batch.tenantId }, select: { slug: true } });
    const portal = loadEnv().PORTAL_BASE_URL;
    const qrUrl = config.showQr && portal ? `${portal.replace(/\/+$/, '')}/portal/${encodeURIComponent(tenant.slug)}` : undefined;
    return {
      layout: (design?.layout ?? batch.layout) as Layout,
      config,
      plan: { name: plan.name, price: plan.price.toFixed(2), validitySeconds: plan.validitySeconds, dataMiB: plan.dataMiB, uptimeSeconds: plan.uptimeSeconds, downKbps: plan.downKbps, upKbps: plan.upKbps },
      codes: vouchers.map((v) => v.username),
      title: `Cards: ${plan.name}`,
      ...(qrUrl ? { qrUrl } : {}),
    };
  }
}

const idSchema = z.uuid();
const HTML = 'text/html; charset=utf-8';
// A printable page cannot run scripts or load anything but the provider's own https logo and uploaded picture.
const CSP = "default-src 'none'; img-src https: data:; style-src 'unsafe-inline'";

@Controller('card-designs')
export class CardDesignsController {
  constructor(private readonly designs: CardDesignsService) {}

  @Staff('cards.manage')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body({ schema: createDesignSchema }) body: CreateDesign) {
    return this.designs.create(user, body);
  }

  @Can(AccessPolicy, 'seller')
  @Get()
  list(@CurrentUser() user: AuthUser, @Query({ schema: listDesignsSchema }) query: ListDesigns) {
    return this.designs.list(user, query);
  }

  @Can(AccessPolicy, 'seller')
  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.designs.get(user, id);
  }

  @Can(AccessPolicy, 'seller')
  @Get(':id/preview')
  @Header('content-type', HTML)
  @Header('content-security-policy', CSP)
  preview(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.designs.preview(user, id);
  }

  @Staff('cards.manage')
  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: updateDesignSchema }) body: UpdateDesign) {
    return this.designs.update(user, id, body);
  }

  @Staff('cards.manage')
  @Delete(':id')
  @HttpCode(200)
  remove(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string) {
    return this.designs.remove(user, id);
  }
}

/** The printable cards of a batch, for the seller who made it or an admin. */
@Controller('batches')
export class BatchPrintController {
  constructor(private readonly designs: CardDesignsService) {}

  @Can(AccessPolicy, 'seller')
  @Get(':id/print')
  @Header('content-type', HTML)
  @Header('content-security-policy', CSP)
  print(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Query({ schema: printSchema }) query: PrintQuery) {
    return this.designs.printBatch(user, id, query);
  }

  /** The same cards as a PDF file to download. */
  @Can(AccessPolicy, 'seller')
  @Get(':id/pdf')
  @Header('content-type', 'application/pdf')
  @Header('cache-control', 'private, no-store')
  async pdf(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Query({ schema: printSchema }) query: PrintQuery, @Res({ passthrough: true }) res: Response) {
    res.setHeader('content-disposition', 'attachment; filename="cards.pdf"');
    return new StreamableFile(await this.designs.printBatchPdf(user, id, query));
  }
}
