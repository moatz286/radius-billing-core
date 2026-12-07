import { randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService, type Plan } from '@app/database';
import { effectiveRate, enqueueLimitChange, enqueueLimitChangeForUsers, fupGroupName, fupRate, planSpecOf, readWindows, syncPlanGroup } from '@app/radius';
import { isUniqueViolation } from '../../common/db-errors.js';
import { tenantScope } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import type { Burst, CreatePlan, FairUse, ListPlans, UpdatePlan } from './plans.schemas.js';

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
    burst:
      p.burstDownKbps == null || p.burstUpKbps == null || p.burstThresholdDownKbps == null || p.burstThresholdUpKbps == null || p.burstTimeSeconds == null
        ? null
        : { downKbps: p.burstDownKbps, upKbps: p.burstUpKbps, thresholdDownKbps: p.burstThresholdDownKbps, thresholdUpKbps: p.burstThresholdUpKbps, timeSeconds: p.burstTimeSeconds },
    fairUse: p.fupAfterMiB == null || p.fupDownKbps == null || p.fupUpKbps == null ? null : { afterMiB: p.fupAfterMiB, downKbps: p.fupDownKbps, upKbps: p.fupUpKbps },
    speedWindows: readWindows(p.speedWindows),
    isActive: p.isActive,
  };
}

/** The five burst columns for a burst (or all null). Bursting below the plan speed makes no sense and would be refused by the router. */
function burstColumns(burst: Burst | null | undefined, rates: { upKbps: number; downKbps: number }) {
  if (burst === undefined) return {};
  if (burst === null) return { burstDownKbps: null, burstUpKbps: null, burstThresholdDownKbps: null, burstThresholdUpKbps: null, burstTimeSeconds: null };
  if (burst.downKbps < rates.downKbps || burst.upKbps < rates.upKbps) throw new BadRequestException('The burst speed cannot be lower than the plan speed');
  if (burst.thresholdDownKbps > burst.downKbps || burst.thresholdUpKbps > burst.upKbps) throw new BadRequestException('The burst threshold cannot be higher than the burst speed');
  return { burstDownKbps: burst.downKbps, burstUpKbps: burst.upKbps, burstThresholdDownKbps: burst.thresholdDownKbps, burstThresholdUpKbps: burst.thresholdUpKbps, burstTimeSeconds: burst.timeSeconds };
}

/** The three fair-use columns (or all null). Slowing down to a speed above the plan's would be no limit at all, and a line past the data cap is never reached. */
function fairUseColumns(fairUse: FairUse | null | undefined, plan: { upKbps: number; downKbps: number; dataMiB: bigint | number | null }) {
  if (fairUse === undefined) return {};
  if (fairUse === null) return { fupAfterMiB: null, fupDownKbps: null, fupUpKbps: null };
  if (fairUse.downKbps > plan.downKbps || fairUse.upKbps > plan.upKbps) throw new BadRequestException('The fair-use speed cannot be higher than the plan speed');
  if (plan.dataMiB !== null && BigInt(fairUse.afterMiB) >= BigInt(plan.dataMiB)) throw new BadRequestException('Fair use must start before the plan\'s data cap, or it never applies');
  return { fupAfterMiB: fairUse.afterMiB, fupDownKbps: fairUse.downKbps, fupUpKbps: fairUse.upKbps };
}

@Injectable()
export class PlansService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  async create(user: AuthUser, input: CreatePlan) {
    const tenantId = tenantScope(user, input.tenantId);
    const { tenantId: _ignored, burst, fairUse, speedWindows, ...fields } = input;
    const radiusGroup = `plan_${randomBytes(6).toString('hex')}`;
    try {
      return await this.db.$transaction(async (tx) => {
        const plan = await tx.plan.create({ data: { ...fields, ...burstColumns(burst, fields), ...fairUseColumns(fairUse, fields), speedWindows, tenantId, radiusGroup } });
        await syncPlanGroup(tx, radiusGroup, planSpecOf(plan));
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
      const { burst, fairUse, ...rest } = changes;
      const next = { upKbps: rest.upKbps ?? existing.upKbps, downKbps: rest.downKbps ?? existing.downKbps, dataMiB: rest.dataMiB === undefined ? existing.dataMiB : rest.dataMiB };
      // Without a new fair-use rule the old one still has to fit what changed.
      const fair = fairUse === undefined && existing.fupAfterMiB != null ? fairUseColumns({ afterMiB: existing.fupAfterMiB, downKbps: existing.fupDownKbps!, upKbps: existing.fupUpKbps! }, next) : fairUseColumns(fairUse, next);
      const plan = await tx.plan.update({ where: { id }, data: { ...rest, ...burstColumns(burst, next), ...fair } });
      const [was, now] = [planSpecOf(existing), planSpecOf(plan)];
      const fupGroup = fupGroupName(plan.radiusGroup);
      // A rule that is gone frees the people it slowed before its group is taken away.
      if (existing.fupAfterMiB != null && plan.fupAfterMiB == null) {
        const slowed = (await tx.radusergroup.findMany({ where: { groupname: fupGroup }, select: { username: true } })).map((r) => r.username);
        await tx.radusergroup.updateMany({ where: { groupname: fupGroup }, data: { groupname: plan.radiusGroup } });
        await enqueueLimitChangeForUsers(tx, slowed, { rateLimit: effectiveRate(now, new Date()) }, 'fair-use-removed', user.id);
      }
      // Everyone on the plan follows at once: the group rows are shared.
      await syncPlanGroup(tx, plan.radiusGroup, now);
      // New logins get the new speed from FreeRADIUS; people already online are told now (those slowed by fair use keep their own speed).
      if (effectiveRate(now, new Date()) !== effectiveRate(was, new Date())) {
        await enqueueLimitChange(tx, plan.id, { rateLimit: effectiveRate(now, new Date()) }, 'plan-changed', user.id, { exceptGroup: fupGroup });
      }
      const [oldFup, newFup] = [fupRate(was), fupRate(now)];
      if (newFup && oldFup !== newFup) {
        const slowed = (await tx.radusergroup.findMany({ where: { groupname: fupGroup }, select: { username: true } })).map((r) => r.username);
        await enqueueLimitChangeForUsers(tx, slowed, { rateLimit: newFup }, 'plan-changed', user.id);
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
