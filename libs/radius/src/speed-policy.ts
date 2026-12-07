import type { PrismaClient } from '@app/database';
import { ATTR } from './attributes.js';
import { effectiveRate, fupRate, planSpecOf } from './plan-rows.js';
import { FUP_SUFFIX, fupGroupName } from './speed-windows.js';
import { enqueueLimitChangeForUsers } from './session-commands.js';
import { syncPlanGroup } from './provision.js';

export interface SpeedPolicyReport {
  /** Plans whose group speed was changed because a window began or ended. */
  windowsChanged: number;
  /** Subscribers slowed down for using up their fair-use data. */
  throttled: number;
  /** Subscribers back at full speed (a renewal or a grant brought their usage under the line, or the rule was removed). */
  released: number;
}

/**
 * Keeps speeds in line with the plans' rules; the job-worker runs it every minute and it is safe to repeat.
 *
 * Windows: when the speed a plan should have now differs from what its group carries, the group is rewritten (new logins get
 * it from FreeRADIUS) and everyone online on it is told by a limit change, without being disconnected. Subscribers who are
 * slowed down keep their fair-use speed.
 *
 * Fair use: an active subscriber whose usage this period (finished sessions plus what the open ones have used so far) reaches
 * the plan's line moves to the plan's `_fup` group, the same limits at the slower speed, and is told at once. When the usage
 * falls back under the line (a renewal reset it, or extra quota was granted), or the plan no longer has the rule, they move back.
 */
export async function applySpeedPolicies(db: PrismaClient, o: { now?: Date; limit?: number } = {}): Promise<SpeedPolicyReport> {
  const now = o.now ?? new Date();
  const limit = o.limit ?? 500;
  const report: SpeedPolicyReport = { windowsChanged: 0, throttled: 0, released: 0 };

  // Windows.
  const windowed = await db.plan.findMany({ where: { NOT: { speedWindows: { equals: [] } } } });
  for (const row of windowed) {
    const plan = planSpecOf(row);
    const want = effectiveRate(plan, now);
    const have = (await db.radgroupreply.findFirst({ where: { groupname: row.radiusGroup, attribute: ATTR.rateLimit } }))?.value;
    if (have === want) continue;
    await db.$transaction(async (tx) => {
      await syncPlanGroup(tx, row.radiusGroup, plan, now);
      const online = await tx.$queryRaw<{ username: string }[]>`
        SELECT DISTINCT a.username
        FROM radacct a
        JOIN (SELECT username, "planId" FROM "Voucher" UNION ALL SELECT username, "planId" FROM "Subscriber") v ON v.username = a.username
        WHERE a.acctstoptime IS NULL AND v."planId" = ${row.id}::uuid
          AND NOT EXISTS (SELECT 1 FROM radusergroup g WHERE g.username = a.username AND g.groupname = ${fupGroupName(row.radiusGroup)})`;
      await enqueueLimitChangeForUsers(tx, online.map((r) => r.username), { rateLimit: want }, 'speed-window', 'system');
    });
    report.windowsChanged++;
  }

  // Fair use: who is over the line now, and in which group they are.
  const rows = await db.$queryRaw<{ username: string; planId: string; radiusGroup: string; over: boolean; slowed: boolean; hasRule: boolean }[]>`
    SELECT s.username, p.id::text AS "planId", p."radiusGroup",
           (p."fupAfterMiB" IS NOT NULL AND coalesce(u.closed_octets, 0) + coalesce(open.octets, 0) >= p."fupAfterMiB"::bigint * 1048576) AS over,
           (g.groupname = p."radiusGroup" || ${FUP_SUFFIX}) AS slowed,
           (p."fupAfterMiB" IS NOT NULL) AS "hasRule"
    FROM "Subscriber" s
    JOIN "Plan" p ON p.id = s."planId"
    JOIN radusergroup g ON g.username = s.username
    LEFT JOIN voucher_usage u ON u.username = s.username
    LEFT JOIN (
      SELECT a.username, sum(coalesce(a.acctinputoctets, 0) + coalesce(a.acctoutputoctets, 0)) AS octets
      FROM radacct a
      WHERE a.acctstoptime IS NULL AND a.username IS NOT NULL AND coalesce(a.acctupdatetime, a.acctstarttime) > now() - interval '2 hours'
      GROUP BY a.username
    ) open ON open.username = s.username
    WHERE s.status = 'ACTIVE'
      AND ((p."fupAfterMiB" IS NOT NULL AND (g.groupname = p."radiusGroup" OR g.groupname = p."radiusGroup" || ${FUP_SUFFIX}))
           OR g.groupname = p."radiusGroup" || ${FUP_SUFFIX})
    LIMIT ${limit * 4}`;
  const toSlow = rows.filter((r) => r.hasRule && r.over && !r.slowed).slice(0, limit);
  const toRelease = rows.filter((r) => r.slowed && !(r.hasRule && r.over)).slice(0, limit);
  const plans = new Map((await db.plan.findMany({ where: { id: { in: [...new Set([...toSlow, ...toRelease].map((r) => r.planId))] } } })).map((p) => [p.id, planSpecOf(p)]));

  for (const [list, slow] of [[toSlow, true], [toRelease, false]] as const) {
    const byPlan = new Map<string, string[]>();
    for (const r of list) byPlan.set(r.planId, [...(byPlan.get(r.planId) ?? []), r.username]);
    for (const [planId, usernames] of byPlan) {
      const plan = plans.get(planId)!;
      const [from, to] = slow ? [plan.radiusGroup, fupGroupName(plan.radiusGroup)] : [fupGroupName(plan.radiusGroup), plan.radiusGroup];
      const rate = slow ? fupRate(plan) : effectiveRate(plan, now);
      if (!rate) continue;
      await db.$transaction(async (tx) => {
        await tx.radusergroup.updateMany({ where: { username: { in: usernames }, groupname: from }, data: { groupname: to } });
        await enqueueLimitChangeForUsers(tx, usernames, { rateLimit: rate }, slow ? 'fair-use' : 'fair-use-over', 'system');
      });
      if (slow) report.throttled += usernames.length;
      else report.released += usernames.length;
    }
  }
  return report;
}
