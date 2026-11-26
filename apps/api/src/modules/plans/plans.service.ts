import { randomBytes } from 'node:crypto';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService, type Plan } from '@app/database';
import { enqueueLimitChange, syncPlanGroup } from '@app/radius';
import { isUniqueViolation } from '../../common/db-errors.js';
import { tenantScope } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import type { CreatePlan, ListPlans, UpdatePlan } from './plans.schemas.js';

/** A plan as the API returns it: money as a string, the data cap as a number, no FreeRADIUS internals. */
export function presentPlan(p: Plan) {
  return {
    id: p.id,
    tenantId: p.tenantId,
    code: p.code,
    name: p.name,
    price: p.price.toFixed(2),
    validitySeconds: p.validitySeconds,
    uptimeSeconds: p.uptimeSeconds,
    dataMiB: p.dataMiB === null ? null : Number(p.dataMiB),
    downKbps: p.downKbps,
    upKbps: p.upKbps,
    simultaneousUse: p.simultaneousUse,
    macBind: p.macBind,
    idleTimeout: p.idleTimeout,
    interimInterval: p.interimInterval,
    isActive: p.isActive,
  };
}

@Injectable()
export class PlansService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  async create(user: AuthUser, input: CreatePlan) {
    const tenantId = tenantScope(user, input.tenantId);
    const { tenantId: _ignored, ...fields } = input;
    const radiusGroup = `plan_${randomBytes(6).toString('hex')}`;
    try {
      return await this.db.$transaction(async (tx) => {
        const plan = await tx.plan.create({ data: { ...fields, tenantId, radiusGroup } });
        await syncPlanGroup(tx, radiusGroup, plan);
        await this.audit.record({ tenantId, actor: user.id, action: 'plan.create', entity: 'Plan', entityId: plan.id, meta: { code: plan.code } }, tx);
        return presentPlan(plan);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new ConflictException(`A plan with code ${input.code} already exists`);
      throw e;
    }
  }

  async list(user: AuthUser, q: ListPlans) {
    const tenantId = tenantScope(user, q.tenantId);
    const plans = await this.db.plan.findMany({
      where: {
        tenantId,
        // Resellers sell plans; they only see the ones that can be sold.
        ...(user.role === 'RESELLER' ? { isActive: true } : q.active === undefined ? {} : { isActive: q.active }),
      },
      orderBy: [{ price: 'asc' }, { code: 'asc' }],
    });
    return plans.map(presentPlan);
  }

  async get(user: AuthUser, id: string) {
    return presentPlan(await this.find(user, id));
  }

  async update(user: AuthUser, id: string, changes: UpdatePlan) {
    const existing = await this.find(user, id);
    return this.db.$transaction(async (tx) => {
      const plan = await tx.plan.update({ where: { id }, data: changes });
      // Everyone on the plan follows at once: the group rows are shared.
      await syncPlanGroup(tx, plan.radiusGroup, plan);
      // New logins get the new speed from FreeRADIUS; people already online are told now.
      if (plan.upKbps !== existing.upKbps || plan.downKbps !== existing.downKbps) {
        await enqueueLimitChange(tx, plan.id, { rateLimit: `${plan.upKbps}k/${plan.downKbps}k` }, 'plan-changed', user.id);
      }
      await this.audit.record(
        { tenantId: existing.tenantId, actor: user.id, action: 'plan.update', entity: 'Plan', entityId: id, meta: { changed: Object.keys(changes) } },
        tx,
      );
      return presentPlan(plan);
    });
  }

  /** The plan, 404 when it is another tenant's (or a reseller asks for an inactive one). */
  async find(user: AuthUser, id: string): Promise<Plan> {
    const plan = await this.db.plan.findFirst({
      where: {
        id,
        ...(user.role === 'SUPER_ADMIN' ? {} : { tenantId: user.tenantId ?? '' }),
        ...(user.role === 'RESELLER' ? { isActive: true } : {}),
      },
    });
    if (!plan) throw new NotFoundException('Plan not found');
    return plan;
  }
}
