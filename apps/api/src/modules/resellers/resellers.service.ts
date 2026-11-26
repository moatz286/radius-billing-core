import { randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService, type Prisma, type Reseller } from '@app/database';
import { isUniqueViolation } from '../../common/db-errors.js';
import { fmt } from '../../common/money.js';
import { resellerScope, tenantScope } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { CredentialsService } from '../auth/credentials.service.js';
import type { CreateReseller, ListResellers, UpdateReseller } from './resellers.schemas.js';

export function presentReseller(r: Reseller) {
  return {
    id: r.id,
    tenantId: r.tenantId,
    parentId: r.parentId,
    name: r.name,
    phone: r.phone,
    balance: fmt(r.balance),
    creditLimit: fmt(r.creditLimit),
    /** What can still be spent: the balance plus the credit line. */
    available: fmt(r.balance.plus(r.creditLimit)),
    discountPct: fmt(r.discountPct),
    isActive: r.isActive,
  };
}

@Injectable()
export class ResellersService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly credentials: CredentialsService,
  ) {}

  async create(user: AuthUser, input: CreateReseller) {
    const tenantId = tenantScope(user, input.tenantId);
    const parent = input.parentId ? await this.db.reseller.findFirst({ where: { id: input.parentId, tenantId } }) : null;
    if (input.parentId && !parent) throw new NotFoundException('Parent reseller not found');

    const id = randomUUID();
    const passwordHash = await this.credentials.hash(input.user.password);
    try {
      return await this.db.$transaction(async (tx) => {
        const reseller = await tx.reseller.create({
          data: {
            id,
            tenantId,
            parentId: parent?.id ?? null,
            // Materialized path: every ancestor, so a subtree is one prefix match.
            path: `${parent?.path ?? '/'}${id}/`,
            name: input.name,
            phone: input.phone ?? null,
            creditLimit: input.creditLimit,
            discountPct: input.discountPct,
          },
        });
        await tx.user.create({
          data: { role: 'RESELLER', tenantId, resellerId: id, email: input.user.email, passwordHash },
        });
        await this.audit.record({ tenantId, actor: user.id, action: 'reseller.create', entity: 'Reseller', entityId: id, meta: { name: input.name } }, tx);
        return presentReseller(reseller);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new ConflictException('A user with this email already exists');
      throw e;
    }
  }

  /** An admin sees every reseller of the tenant; a reseller sees themselves and the resellers under them. */
  async list(user: AuthUser, q: ListResellers) {
    const where: Prisma.ResellerWhereInput = { tenantId: tenantScope(user, q.tenantId) };
    const own = resellerScope(user);
    if (own) {
      const me = await this.db.reseller.findUnique({ where: { id: own } });
      where.path = { startsWith: me?.path ?? `/${own}/` };
    }
    const rows = await this.db.reseller.findMany({ where, orderBy: [{ path: 'asc' }] });
    return rows.map(presentReseller);
  }

  async get(user: AuthUser, id: string) {
    return presentReseller(await this.find(user, id));
  }

  async update(user: AuthUser, id: string, changes: UpdateReseller) {
    const existing = await this.find(user, id);
    return this.db.$transaction(async (tx) => {
      const r = await tx.reseller.update({ where: { id }, data: changes });
      await this.audit.record(
        { tenantId: existing.tenantId, actor: user.id, action: 'reseller.update', entity: 'Reseller', entityId: id, meta: { changed: Object.keys(changes) } },
        tx,
      );
      return presentReseller(r);
    });
  }

  /** The reseller, 404 when it is outside the caller's tenant or (for a reseller) outside their subtree. */
  async find(user: AuthUser, id: string): Promise<Reseller> {
    const where: Prisma.ResellerWhereInput = { id };
    if (user.role !== 'SUPER_ADMIN') where.tenantId = user.tenantId ?? '';
    const r = await this.db.reseller.findFirst({ where });
    if (!r) throw new NotFoundException('Reseller not found');
    const own = resellerScope(user);
    if (own) {
      const me = await this.db.reseller.findUnique({ where: { id: own } });
      if (!me || !r.path.startsWith(me.path)) throw new NotFoundException('Reseller not found');
    }
    return r;
  }

  /** Only an admin moves money between a reseller and the tenant outside a sale. */
  assertAdmin(user: AuthUser): void {
    if (user.role === 'RESELLER') throw new ForbiddenException();
  }
}
