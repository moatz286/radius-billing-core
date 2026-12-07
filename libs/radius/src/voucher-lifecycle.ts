import type { PrismaClient } from '@app/database';
import { bindMac, blockVouchers, setExpiration } from './provision.js';
import { enqueueDisconnects } from './session-commands.js';

const MIB = 1024n * 1024n;

export interface LifecycleOptions {
  now?: Date;
  /** Vouchers handled per call; run again if the report says more remain. */
  batchSize?: number;
  /** Only sessions that started this recently can activate a voucher. Wider than the job interval, so a stalled job catches up. */
  lookbackHours?: number;
}

export interface LifecycleReport {
  activated: number;
  expired: number;
  depleted: number;
  /** Subscribers whose paid period ended. */
  subscribersExpired: number;
  /** Candidates left for the next call because the batch was full. */
  more: boolean;
}

const batch = (o: LifecycleOptions) => o.batchSize ?? 500;

/**
 * A voucher's wall-clock life starts at its first login: UNUSED vouchers that now have a
 * session become ACTIVE, get their end date from the plan, and (for plans that bind a
 * device) are locked to the device that logged in. FreeRADIUS enforces the end date itself
 * through the Expiration row; the status here is what admins and the portal see.
 * Safe to run repeatedly and from several instances: every change is conditional on the
 * status it expects.
 */
export async function activateVouchers(db: PrismaClient, o: LifecycleOptions = {}): Promise<{ activated: number; more: boolean }> {
  const now = o.now ?? new Date();
  const since = new Date(now.getTime() - (o.lookbackHours ?? 48) * 3_600_000);
  const limit = batch(o);
  const rows = await db.$queryRaw<
    { id: string; username: string; planId: string; first_start: Date; mac: string | null }[]
  >`
    SELECT v.id, v.username, v."planId", f.first_start, f.mac
    FROM "Voucher" v
    JOIN LATERAL (
      SELECT a.acctstarttime AS first_start, a.callingstationid AS mac
      FROM radacct a
      WHERE a.username = v.username AND a.acctstarttime >= ${since}
      ORDER BY a.acctstarttime ASC LIMIT 1
    ) f ON true
    WHERE v.status = 'UNUSED'
    ORDER BY f.first_start
    LIMIT ${limit + 1}`;
  const picked = rows.slice(0, limit);
  if (picked.length === 0) return { activated: 0, more: false };

  const plans = new Map((await db.plan.findMany({ where: { id: { in: [...new Set(picked.map((r) => r.planId))] } } })).map((p) => [p.id, p]));
  let activated = 0;
  await db.$transaction(async (tx) => {
    for (const r of picked) {
      const plan = plans.get(r.planId);
      if (!plan) continue;
      const expiresAt = new Date(r.first_start.getTime() + plan.validitySeconds * 1000);
      const { count } = await tx.voucher.updateMany({
        where: { id: r.id, status: 'UNUSED' },
        data: { status: 'ACTIVE', activatedAt: r.first_start, expiresAt, ...(plan.macBind && r.mac ? { boundMac: r.mac } : {}) },
      });
      if (count === 0) continue; // another run or an admin got there first
      await setExpiration(tx, [r.username], expiresAt);
      if (plan.macBind && r.mac) await bindMac(tx, r.username, r.mac);
      activated++;
    }
  });
  return { activated, more: rows.length > limit };
}

/** ACTIVE vouchers past their end date become EXPIRED and are refused at login. */
export async function expireVouchers(db: PrismaClient, o: LifecycleOptions = {}): Promise<{ expired: number; more: boolean }> {
  const now = o.now ?? new Date();
  const limit = batch(o);
  const due = await db.voucher.findMany({
    where: { status: 'ACTIVE', expiresAt: { lte: now } },
    select: { id: true, username: true },
    orderBy: { expiresAt: 'asc' },
    take: limit + 1,
  });
  const picked = due.slice(0, limit);
  if (picked.length === 0) return { expired: 0, more: false };
  const expired = await db.$transaction(async (tx) => {
    const { count } = await tx.voucher.updateMany({ where: { id: { in: picked.map((v) => v.id) }, status: 'ACTIVE' }, data: { status: 'EXPIRED' } });
    const names = picked.map((v) => v.username);
    await blockVouchers(tx, names);
    // Refusing the next login is not enough: whoever is online now must be cut off.
    await enqueueDisconnects(tx, names, 'voucher-expired', 'system');
    return count;
  });
  return { expired, more: due.length > limit };
}

/**
 * ACTIVE vouchers that used up their plan's online time or data become DEPLETED and are refused
 * at login. Usage counts closed sessions (voucher_usage); the FreeRADIUS counters already refuse
 * the login at the same point, so this keeps the status honest for admins and the portal.
 */
export async function depleteVouchers(db: PrismaClient, o: LifecycleOptions = {}): Promise<{ depleted: number; more: boolean }> {
  const limit = batch(o);
  const over = await db.$queryRaw<{ id: string; username: string }[]>`
    SELECT v.id, v.username
    FROM "Voucher" v
    JOIN "Plan" p ON p.id = v."planId"
    JOIN voucher_usage u ON u.username = v.username
    WHERE v.status = 'ACTIVE'
      AND ((p."uptimeSeconds" IS NOT NULL AND u.closed_seconds >= p."uptimeSeconds")
        OR (p."dataMiB" IS NOT NULL AND u.closed_octets >= p."dataMiB" * ${MIB}::bigint))
    ORDER BY u.last_session_at NULLS LAST
    LIMIT ${limit + 1}`;
  const picked = over.slice(0, limit);
  if (picked.length === 0) return { depleted: 0, more: false };
  const depleted = await db.$transaction(async (tx) => {
    const { count } = await tx.voucher.updateMany({ where: { id: { in: picked.map((v) => v.id) }, status: 'ACTIVE' }, data: { status: 'DEPLETED' } });
    const names = picked.map((v) => v.username);
    await blockVouchers(tx, names);
    await enqueueDisconnects(tx, names, 'voucher-depleted', 'system');
    return count;
  });
  return { depleted, more: over.length > limit };
}

/** ACTIVE subscribers past their paid period become EXPIRED, are refused at login, and are cut off if online. */
export async function expireSubscribers(db: PrismaClient, o: LifecycleOptions = {}): Promise<{ expired: number; more: boolean }> {
  const now = o.now ?? new Date();
  const limit = batch(o);
  const due = await db.subscriber.findMany({
    where: { status: 'ACTIVE', expiresAt: { lte: now } },
    select: { id: true, username: true },
    orderBy: { expiresAt: 'asc' },
    take: limit + 1,
  });
  const picked = due.slice(0, limit);
  if (picked.length === 0) return { expired: 0, more: false };
  const expired = await db.$transaction(async (tx) => {
    const { count } = await tx.subscriber.updateMany({ where: { id: { in: picked.map((s) => s.id) }, status: 'ACTIVE', expiresAt: { lte: now } }, data: { status: 'EXPIRED' } });
    const names = picked.map((s) => s.username);
    await blockVouchers(tx, names);
    await enqueueDisconnects(tx, names, 'subscription-expired', 'system');
    return count;
  });
  return { expired, more: due.length > limit };
}

/** All of them, in the order a voucher moves through them, then subscribers. */
export async function runVoucherLifecycle(db: PrismaClient, o: LifecycleOptions = {}): Promise<LifecycleReport> {
  const a = await activateVouchers(db, o);
  const e = await expireVouchers(db, o);
  const d = await depleteVouchers(db, o);
  const s = await expireSubscribers(db, o);
  return { activated: a.activated, expired: e.expired, depleted: d.depleted, subscribersExpired: s.expired, more: a.more || e.more || d.more || s.more };
}
