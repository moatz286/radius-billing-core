import type { PrismaClient } from '@app/database';
import { enqueueDisconnects } from './session-commands.js';

const MIB = 1024n * 1024n;

/**
 * Subscribers online who have used up their plan's time or data are disconnected. FreeRADIUS already refuses their next login (it
 * counts closed sessions), but a session that is open keeps running past the cap, so this counts what the open sessions have used
 * so far (their latest interim update) on top. Safe to repeat: a disconnect already waiting is not queued twice.
 */
export async function enforceSubscriberQuota(db: PrismaClient, o: { limit?: number } = {}): Promise<{ disconnected: number }> {
  const over = await db.$queryRaw<{ username: string }[]>`
    SELECT s.username
    FROM (
      SELECT a.username, sum(coalesce(a.acctinputoctets, 0) + coalesce(a.acctoutputoctets, 0)) AS octets, sum(coalesce(a.acctsessiontime, 0)) AS seconds
      FROM radacct a
      WHERE a.acctstoptime IS NULL AND a.username IS NOT NULL AND coalesce(a.acctupdatetime, a.acctstarttime) > now() - interval '2 hours'
      GROUP BY a.username
    ) open
    JOIN "Subscriber" s ON s.username = open.username AND s.status = 'ACTIVE'
    JOIN "Plan" p ON p.id = s."planId"
    LEFT JOIN voucher_usage u ON u.username = s.username
    WHERE (p."dataMiB" IS NOT NULL AND coalesce(u.closed_octets, 0) + open.octets >= p."dataMiB" * ${MIB}::bigint)
       OR (p."uptimeSeconds" IS NOT NULL AND coalesce(u.closed_seconds, 0) + open.seconds >= p."uptimeSeconds")
    LIMIT ${o.limit ?? 500}`;
  if (over.length === 0) return { disconnected: 0 };
  const disconnected = await db.$transaction((tx) => enqueueDisconnects(tx, over.map((r) => r.username), 'quota-exhausted', 'system'));
  return { disconnected };
}
