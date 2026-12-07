import type { Prisma } from '@app/database';
import type { Tx } from './provision.js';

/**
 * Queues a Disconnect for every session these vouchers have open. The net-worker delivers it.
 * Safe to call repeatedly: the database allows one open disconnect per session and device.
 * Sessions on a device that is not registered (or is switched off) cannot be reached and are skipped.
 * Returns how many were queued.
 */
export function enqueueDisconnects(tx: Tx, usernames: string[], reason: string, requestedBy: string): Promise<number> {
  if (usernames.length === 0) return Promise.resolve(0);
  return tx.$executeRaw`
    INSERT INTO "SessionCommand" (id, "tenantId", kind, status, username, "acctSessionId", "nasIp", reason, "requestedBy")
    SELECT gen_random_uuid(), n."tenantId", 'DISCONNECT'::"SessionCommandKind", 'PENDING'::"SessionCommandStatus",
           a.username, a.acctsessionid, n."tunnelIp", ${reason}, ${requestedBy}
    FROM radacct a
    JOIN nas n ON n.nasname = host(a.nasipaddress)
    WHERE a.acctstoptime IS NULL AND a.username = ANY(${usernames}::text[]) AND n."isActive"
    ON CONFLICT (kind, "acctSessionId", "nasIp") WHERE kind = 'DISCONNECT' AND status IN ('PENDING', 'CLAIMED')
    DO NOTHING`;
}

/** Queues a Disconnect for one session (an admin pressed the button). Returns the command id, or null if it was already queued. */
export async function enqueueDisconnectForSession(tx: Tx, o: { radacctId: string; reason: string; requestedBy: string }): Promise<string | null> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO "SessionCommand" (id, "tenantId", kind, status, username, "acctSessionId", "nasIp", reason, "requestedBy")
    SELECT gen_random_uuid(), n."tenantId", 'DISCONNECT'::"SessionCommandKind", 'PENDING'::"SessionCommandStatus",
           a.username, a.acctsessionid, n."tunnelIp", ${o.reason}, ${o.requestedBy}
    FROM radacct a
    JOIN nas n ON n.nasname = host(a.nasipaddress)
    WHERE a.radacctid = ${o.radacctId}::bigint AND a.acctstoptime IS NULL AND a.username IS NOT NULL AND n."isActive"
    ON CONFLICT (kind, "acctSessionId", "nasIp") WHERE kind = 'DISCONNECT' AND status IN ('PENDING', 'CLAIMED')
    DO NOTHING
    RETURNING id`;
  return rows[0]?.id ?? null;
}

export interface LimitChange {
  /** "up/down" as RouterOS reads it, e.g. "512k/2048k". */
  rateLimit: string;
}

/** Queues a limit change for every session online on a plan's vouchers and subscribers (the plan's speed was edited). Returns how many. */
export function enqueueLimitChange(tx: Tx, planId: string, change: LimitChange, reason: string, requestedBy: string, o: { exceptGroup?: string } = {}): Promise<number> {
  const payload = JSON.stringify(change);
  return tx.$executeRaw`
    INSERT INTO "SessionCommand" (id, "tenantId", kind, status, username, "acctSessionId", "nasIp", payload, reason, "requestedBy")
    SELECT gen_random_uuid(), n."tenantId", 'SET_LIMITS'::"SessionCommandKind", 'PENDING'::"SessionCommandStatus",
           a.username, a.acctsessionid, n."tunnelIp", ${payload}::jsonb, ${reason}, ${requestedBy}
    FROM radacct a
    JOIN (SELECT username, "planId" FROM "Voucher" UNION ALL SELECT username, "planId" FROM "Subscriber") v ON v.username = a.username
    JOIN nas n ON n.nasname = host(a.nasipaddress)
    WHERE a.acctstoptime IS NULL AND v."planId" = ${planId}::uuid AND n."isActive"
      AND (${o.exceptGroup ?? null}::text IS NULL OR NOT EXISTS (SELECT 1 FROM radusergroup g WHERE g.username = a.username AND g.groupname = ${o.exceptGroup ?? null}))`;
}

/** Queues a limit change for the open sessions of these users (a window began, or fair use slowed or released them). Returns how many. */
export function enqueueLimitChangeForUsers(tx: Tx, usernames: string[], change: LimitChange, reason: string, requestedBy: string): Promise<number> {
  if (usernames.length === 0) return Promise.resolve(0);
  const payload = JSON.stringify(change);
  return tx.$executeRaw`
    INSERT INTO "SessionCommand" (id, "tenantId", kind, status, username, "acctSessionId", "nasIp", payload, reason, "requestedBy")
    SELECT gen_random_uuid(), n."tenantId", 'SET_LIMITS'::"SessionCommandKind", 'PENDING'::"SessionCommandStatus",
           a.username, a.acctsessionid, n."tunnelIp", ${payload}::jsonb, ${reason}, ${requestedBy}
    FROM radacct a
    JOIN nas n ON n.nasname = host(a.nasipaddress)
    WHERE a.acctstoptime IS NULL AND a.username = ANY(${usernames}::text[]) AND n."isActive"`;
}

export type { Prisma };
