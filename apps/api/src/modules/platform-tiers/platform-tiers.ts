import { BadRequestException, Body, Controller, Get, Injectable, Module, Param, Put } from '@nestjs/common';
import { CurrentUser, Public } from '@nestjs/authentication';
import { z } from 'zod';
import { DatabaseModule, DatabaseService, type PlatformTier } from '@app/database';
import { Owner } from '../../common/owner.decorator.js';
import { AuditModule } from '../audit/audit.module.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';

const name = z.string().trim().min(1).max(80);
const count = (max: number) => z.number().int().min(0).max(max);
export const tierCodeSchema = z.string().trim().toUpperCase().regex(/^[A-Z0-9_]{2,40}$/, 'Capital letters, digits and _');
export const saveTierSchema = z.object({
  nameAr: name,
  nameEn: name,
  subscribers: count(1_000_000).min(1),
  servers: count(10_000).min(1),
  cards: count(100_000_000).min(1),
  giftSubscribers: count(1_000_000).default(0),
  giftCards: count(100_000_000).default(0),
  price: z.number().min(0).max(1_000_000_000).multipleOf(0.01),
  isActive: z.boolean().default(true),
});
export type SaveTier = z.infer<typeof saveTierSchema>;

/** The limits a package sets on a provider: what it sells plus the gift. */
export const tierLimits = (t: PlatformTier) => ({ subscribers: t.subscribers + t.giftSubscribers, servers: t.servers, cardsPerMonth: t.cards + t.giftCards });

const present = (t: PlatformTier) => ({
  code: t.code, nameAr: t.nameAr, nameEn: t.nameEn, subscribers: t.subscribers, servers: t.servers, cards: t.cards,
  giftSubscribers: t.giftSubscribers, giftCards: t.giftCards, price: t.price.toString(), isActive: t.isActive,
});

/** The packages the platform sells to providers. The owner edits them; nothing here changes what a provider already pays. */
@Injectable()
export class PlatformTiersService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  async list(all = false) {
    return (await this.db.platformTier.findMany({ where: all ? {} : { isActive: true }, orderBy: [{ price: 'asc' }, { code: 'asc' }] })).map(present);
  }

  /** The package to put a provider on. A new sign-up can only choose one that is offered now. */
  async choose(code: string, offeredOnly: boolean): Promise<PlatformTier> {
    const tier = await this.db.platformTier.findUnique({ where: { code } });
    if (!tier || (offeredOnly && !tier.isActive)) throw new BadRequestException('Choose a package');
    return tier;
  }

  async save(user: AuthUser, code: string, input: SaveTier) {
    return this.db.$transaction(async (tx) => {
      const row = await tx.platformTier.upsert({ where: { code }, create: { code, ...input }, update: input });
      await this.audit.record({ tenantId: null, actor: user.id, action: 'platform-tier.save', entity: 'PlatformTier', entityId: code, meta: { ...input } }, tx);
      return present(row);
    });
  }
}

@Controller('platform')
export class PlatformTiersController {
  constructor(private readonly tiers: PlatformTiersService) {}

  /** Public: the packages on offer, for the platform page and the sign-up form. */
  @Public()
  @Get('tiers')
  offered() {
    return this.tiers.list();
  }

  /** Every package, those no longer offered too. */
  @Owner()
  @Get('tiers/all')
  all() {
    return this.tiers.list(true);
  }

  /** Creates a package or replaces its details. To stop offering one, send `isActive: false`. */
  @Owner()
  @Put('tiers/:code')
  save(@CurrentUser() user: AuthUser, @Param('code', { schema: tierCodeSchema }) code: string, @Body({ schema: saveTierSchema }) body: SaveTier) {
    return this.tiers.save(user, code, body);
  }
}

@Module({ imports: [DatabaseModule, AuditModule], controllers: [PlatformTiersController], providers: [PlatformTiersService], exports: [PlatformTiersService] })
export class PlatformTiersModule {}
