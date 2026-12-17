import type { PrismaClient } from '@app/database';
import { blockVouchers, deprovisionVouchers } from './provision.js';
import { enqueueDisconnects } from './session-commands.js';

/** What a provider chose for its subscribers. Stored in `Tenant.settings.subscribers`; every field is optional there. */
export interface SubscriberPolicy {
  /**
   * Khartoum hour (0-23) at which paid periods end. A period that would end at 10:30 runs on to the next such hour, so
   * the customer never loses time he paid for. null: the period ends the moment it is up.
   */
  expiryHour: number | null;
  /** Suspend a subscriber who has owed money for this many days. A payment that clears the debt lifts it. */
  stopDebtors: { enabled: boolean; afterDays: number };
  /** Delete a subscriber (and the login) this many months after the paid period ended. Debtors are kept. */
  deleteExpired: { enabled: boolean; afterMonths: number };
}

export const DEFAULT_SUBSCRIBER_POLICY: SubscriberPolicy = {
  expiryHour: null,
  stopDebtors: { enabled: false, afterDays: 3 },
  deleteExpired: { enabled: false, afterMonths: 3 },
};

const int = (v: unknown, min: number, max: number): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null);

/** Reads the policy out of a tenant's settings, ignoring anything malformed (a bad value falls back to the default). */
export function readSubscriberPolicy(settings: unknown): SubscriberPolicy {
  const raw = ((settings ?? {}) as { subscribers?: Record<string, any> }).subscribers ?? {};
  const d = DEFAULT_SUBSCRIBER_POLICY;
  return {
    expiryHour: raw.expiryHour === null ? null : (int(raw.expiryHour, 0, 23) ?? d.expiryHour),
    stopDebtors: { enabled: raw.stopDebtors?.enabled === true, afterDays: int(raw.stopDebtors?.afterDays, 1, 60) ?? d.stopDebtors.afterDays },
    deleteExpired: { enabled: raw.deleteExpired?.enabled === true, afterMonths: int(raw.deleteExpired?.afterMonths, 1, 24) ?? d.deleteExpired.afterMonths },
  };
}

const KHARTOUM_OFFSET_MS = 2 * 3_600_000; // UTC+2, no daylight saving

/** The first moment at or after `at` that is `hour`:00 in Khartoum. */
export function alignToHour(at: Date, hour: number | null): Date {
  if (hour === null) return at;
  const local = new Date(at.getTime() + KHARTOUM_OFFSET_MS);
  const candidate = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hour);
  const next = candidate >= local.getTime() ? candidate : candidate + 86_400_000;
  return new Date(next - KHARTOUM_OFFSET_MS);
}

export const subtractMonths = (at: Date, months: number): Date => {
  const d = new Date(at);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d;
};

export interface PolicyOptions {
  now?: Date;
  /** Subscribers handled per tenant per call. */
  batchSize?: number;
}

interface PolicyTenant {
  id: string;
  policy: SubscriberPolicy;
}

async function tenantsWith(db: PrismaClient, key: 'stopDebtors' | 'deleteExpired'): Promise<PolicyTenant[]> {
  const rows = await db.$queryRaw<{ id: string; settings: unknown }[]>`
    SELECT id, settings FROM "Tenant" WHERE status = 'ACTIVE' AND settings -> 'subscribers' -> ${key} ->> 'enabled' = 'true'`;
  return rows.map((r) => ({ id: r.id, policy: readSubscriberPolicy(r.settings) }));
}

/** Who each policy would act on right now, without acting. For the screen that asks "are you sure?". */
export async function previewSubscriberPolicy(db: PrismaClient, tenantId: string, policy: SubscriberPolicy, now = new Date()) {
  const debtCutoff = new Date(now.getTime() - policy.stopDebtors.afterDays * 86_400_000);
  const [toSuspend, toDelete] = await Promise.all([
    db.subscriber.count({ where: { tenantId, status: { notIn: ['DISABLED', 'TRASHED'] }, balance: { lt: 0 }, debtSince: { lte: debtCutoff } } }),
    db.subscriber.count({ where: { tenantId, status: 'EXPIRED', balance: { gte: 0 }, expiresAt: { lt: subtractMonths(now, policy.deleteExpired.afterMonths) } } }),
  ]);
  return { wouldSuspend: toSuspend, wouldDelete: toDelete };
}

/** Suspends subscribers who have owed money for longer than their provider allows, and cuts them off if online. */
export async function suspendDebtors(db: PrismaClient, o: PolicyOptions = {}): Promise<{ suspended: number }> {
  const now = o.now ?? new Date();
  let suspended = 0;
  for (const tenant of await tenantsWith(db, 'stopDebtors')) {
    const cutoff = new Date(now.getTime() - tenant.policy.stopDebtors.afterDays * 86_400_000);
    const due = await db.subscriber.findMany({
      where: { tenantId: tenant.id, status: { notIn: ['DISABLED', 'TRASHED'] }, balance: { lt: 0 }, debtSince: { lte: cutoff } },
      select: { id: true, username: true },
      orderBy: { debtSince: 'asc' },
      take: o.batchSize ?? 200,
    });
    if (due.length === 0) continue;
    suspended += await db.$transaction(async (tx) => {
      const { count } = await tx.subscriber.updateMany({
        where: { id: { in: due.map((s) => s.id) }, status: { notIn: ['DISABLED', 'TRASHED'] }, balance: { lt: 0 }, debtSince: { lte: cutoff } },
        data: { status: 'DISABLED', disabledReason: 'DEBT' },
      });
      const names = due.map((s) => s.username);
      await blockVouchers(tx, names);
      await enqueueDisconnects(tx, names, 'subscriber-debt', 'system');
      await tx.auditLog.create({ data: { tenantId: tenant.id, actor: 'system', action: 'subscriber.suspend-debtors', entity: 'Tenant', entityId: tenant.id, meta: { count, afterDays: tenant.policy.stopDebtors.afterDays } } });
      return count;
    });
  }
  return { suspended };
}

/** Deletes subscribers whose period ended longer ago than their provider keeps them. Irreversible; the ledgers stay. */
export async function purgeExpiredSubscribers(db: PrismaClient, o: PolicyOptions = {}): Promise<{ deleted: number }> {
  const now = o.now ?? new Date();
  let deleted = 0;
  for (const tenant of await tenantsWith(db, 'deleteExpired')) {
    const cutoff = subtractMonths(now, tenant.policy.deleteExpired.afterMonths);
    const old = await db.subscriber.findMany({
      where: { tenantId: tenant.id, status: 'EXPIRED', balance: { gte: 0 }, expiresAt: { lt: cutoff } },
      select: { id: true, username: true },
      orderBy: { expiresAt: 'asc' },
      take: o.batchSize ?? 200,
    });
    if (old.length === 0) continue;
    deleted += await db.$transaction(async (tx) => {
      const { count } = await tx.subscriber.deleteMany({ where: { id: { in: old.map((s) => s.id) }, status: 'EXPIRED', balance: { gte: 0 }, expiresAt: { lt: cutoff } } });
      await deprovisionVouchers(tx, old.map((s) => s.username));
      await tx.auditLog.create({ data: { tenantId: tenant.id, actor: 'system', action: 'subscriber.purge-expired', entity: 'Tenant', entityId: tenant.id, meta: { count, afterMonths: tenant.policy.deleteExpired.afterMonths, usernames: old.slice(0, 50).map((s) => s.username) } } });
      return count;
    });
  }
  return { deleted };
}

/** How long a deleted subscriber stays restorable. */
export const TRASH_RETENTION_DAYS = 30;

/** Permanently removes what has been in the trash longer than the retention. The ledgers and the accounting history stay. */
export async function purgeTrash(db: PrismaClient, o: PolicyOptions = {}): Promise<{ deleted: number }> {
  const now = o.now ?? new Date();
  const cutoff = new Date(now.getTime() - TRASH_RETENTION_DAYS * 86_400_000);
  const old = await db.subscriber.findMany({ where: { status: 'TRASHED', trashedAt: { lt: cutoff } }, select: { id: true, username: true, tenantId: true }, orderBy: { trashedAt: 'asc' }, take: o.batchSize ?? 200 });
  if (old.length === 0) return { deleted: 0 };
  return db.$transaction(async (tx) => {
    const { count } = await tx.subscriber.deleteMany({ where: { id: { in: old.map((s) => s.id) }, status: 'TRASHED', trashedAt: { lt: cutoff } } });
    await deprovisionVouchers(tx, old.map((s) => s.username));
    for (const tenantId of new Set(old.map((s) => s.tenantId))) {
      await tx.auditLog.create({ data: { tenantId, actor: 'system', action: 'subscriber.purge-trash', entity: 'Tenant', entityId: tenantId, meta: { count: old.filter((s) => s.tenantId === tenantId).length, retentionDays: TRASH_RETENTION_DAYS } } });
    }
    return { deleted: count };
  });
}
