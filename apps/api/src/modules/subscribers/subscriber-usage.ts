import { Controller, Get, Header, Injectable, Param, Query, Res, StreamableFile } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import type { Response } from 'express';
import { z } from 'zod';
import { DatabaseService, Prisma } from '@app/database';
import { AccessPolicy } from '../../common/access.policy.js';
import { CSV_BOM, csvRow } from '../../common/csv.js';
import { formatKhartoum, khartoumDayEnd, khartoumDayStart, khartoumToday } from '../../common/khartoum.js';
import { resellerScope, tenantScope } from '../../common/tenancy/tenant-scope.js';
import type { AuthUser } from '../auth/auth-user.js';
import { rangeSchema, resolveRange } from '../reports/reports.service.js';
import { SubscribersService } from './subscribers.service.js';

const idSchema = z.uuid();

export const usageHistorySchema = rangeSchema.omit({ tenantId: true });
export type UsageHistoryQuery = z.infer<typeof usageHistorySchema>;

export const sessionsSchema = usageHistorySchema.extend({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  /** The `nextCursor` of the previous page. */
  cursor: z.string().regex(/^\d{1,18}-\d{1,18}$/).optional(),
});
export type SessionsQuery = z.infer<typeof sessionsSchema>;

export const topUsageSchema = rangeSchema.extend({
  sort: z.enum(['bytes', 'seconds']).default('bytes'),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  planId: z.uuid().optional(),
  groupId: z.uuid().optional(),
});
export type TopUsageQuery = z.infer<typeof topUsageSchema>;

const EXPORT_MAX = 10_000;
const DAY_MS = 86_400_000;
const number = (v: string | null) => (v === null ? 0 : Number(v));

interface DayRow { day: string; sessions: number; seconds: string; input: string; output: string }
interface SessionRow { id: string; startedUs: string; started: Date; stopped: Date | null; seconds: string | null; input: string | null; output: string | null; ip: string | null; mac: string | null; nas: string; cause: string | null; ssid: string | null }

@Injectable()
export class SubscriberUsageService {
  constructor(
    private readonly db: DatabaseService,
    private readonly subscribers: SubscribersService,
  ) {}

  /**
   * Traffic per Khartoum day for one subscriber. Days the rollup has covered come from it (it outlives radacct's online retention); today
   * and any day it has not reached yet are counted from the sessions themselves. A session counts on the day it started.
   */
  async history(user: AuthUser, id: string, q: UsageHistoryQuery) {
    const sub = await this.subscribers.find(user, id);
    const { from, to } = resolveRange(q);
    const rows = await this.db.$queryRaw<DayRow[]>`
      SELECT day::text AS day, sum(sessions)::int AS sessions, sum(seconds)::text AS seconds, sum(inp)::text AS input, sum(outp)::text AS output
      FROM (
        SELECT u.day, u.sessions, u.session_seconds AS seconds, u.input_octets AS inp, u.output_octets AS outp
        FROM usage_daily u
        WHERE u.username = ${sub.username} AND u.day BETWEEN ${from}::date AND ${to}::date
        UNION ALL
        SELECT d.day, 1, coalesce(a.acctsessiontime, 0), coalesce(a.acctinputoctets, 0), coalesce(a.acctoutputoctets, 0)
        FROM radacct a
        CROSS JOIN LATERAL (SELECT (a.acctstarttime AT TIME ZONE 'Africa/Khartoum')::date AS day) d
        WHERE a.username = ${sub.username}
          AND a.acctstarttime >= (${from}::date)::timestamp AT TIME ZONE 'Africa/Khartoum'
          AND a.acctstarttime <  ((${to}::date) + 1)::timestamp AT TIME ZONE 'Africa/Khartoum'
          AND NOT EXISTS (SELECT 1 FROM usage_rollup_state s WHERE s.day = d.day)
      ) x
      GROUP BY day ORDER BY day`;
    const byDay = new Map(rows.map((r) => [r.day, r]));
    const days: { day: string; sessions: number; seconds: number; inputOctets: number; outputOctets: number }[] = [];
    for (let at = Date.parse(`${from}T00:00:00Z`); at <= Date.parse(`${to}T00:00:00Z`); at += DAY_MS) {
      const day = new Date(at).toISOString().slice(0, 10);
      const r = byDay.get(day);
      days.push({ day, sessions: r?.sessions ?? 0, seconds: number(r?.seconds ?? null), inputOctets: number(r?.input ?? null), outputOctets: number(r?.output ?? null) });
    }
    const sum = (f: (d: (typeof days)[number]) => number) => days.reduce((n, d) => n + f(d), 0);
    const bytes = (d: (typeof days)[number]) => d.inputOctets + d.outputOctets;
    const busiest = days.reduce<(typeof days)[number] | null>((best, d) => (bytes(d) > (best ? bytes(best) : 0) ? d : best), null);
    return {
      subscriberId: sub.id,
      username: sub.username,
      from,
      to,
      totals: { sessions: sum((d) => d.sessions), seconds: sum((d) => d.seconds), inputOctets: sum((d) => d.inputOctets), outputOctets: sum((d) => d.outputOctets), averageBytesPerDay: Math.round(sum(bytes) / days.length), busiestDay: busiest ? { day: busiest.day, bytes: bytes(busiest) } : null },
      days,
    };
  }

  private sessionRows(username: string, from: string, to: string, take: number, cursor?: string) {
    // Newest first by start time; the cursor is the last row's start (microseconds) and id, so sessions that started together are not skipped.
    const [us, rid] = cursor ? cursor.split('-') : [null, null];
    return this.db.$queryRaw<SessionRow[]>`
      SELECT a.radacctid::text AS id, (extract(epoch from a.acctstarttime) * 1000000)::bigint::text AS "startedUs", a.acctstarttime AS started, a.acctstoptime AS stopped, a.acctsessiontime::text AS seconds,
             a.acctinputoctets::text AS input, a.acctoutputoctets::text AS output, host(a.framedipaddress) AS ip,
             a.callingstationid AS mac, host(a.nasipaddress) AS nas, a.acctterminatecause AS cause, a.calledstationid AS ssid
      FROM radacct a
      WHERE a.username = ${username}
        AND a.acctstarttime >= ${khartoumDayStart(from)} AND a.acctstarttime < ${khartoumDayEnd(to)}
        AND (${us}::bigint IS NULL OR (a.acctstarttime, a.radacctid) < ('epoch'::timestamptz + ${us}::bigint * interval '1 microsecond', ${rid}::bigint))
      ORDER BY a.acctstarttime DESC, a.radacctid DESC LIMIT ${take}`;
  }

  /** Every session in the range, newest first, a page at a time. */
  async sessions(user: AuthUser, id: string, q: SessionsQuery) {
    const sub = await this.subscribers.find(user, id);
    const { from, to } = resolveRange(q);
    const rows = await this.sessionRows(sub.username, from, to, q.limit + 1, q.cursor);
    const items = rows.slice(0, q.limit).map((r) => ({
      id: r.id, startedAt: r.started, stoppedAt: r.stopped, seconds: r.seconds === null ? null : Number(r.seconds),
      inputOctets: r.input === null ? null : Number(r.input), outputOctets: r.output === null ? null : Number(r.output),
      ip: r.ip, mac: r.mac, device: r.nas, terminateCause: r.cause,
    }));
    return { from, to, items, nextCursor: rows.length > q.limit ? `${rows[q.limit - 1]!.startedUs}-${rows[q.limit - 1]!.id}` : null };
  }

  /** The same sessions as a spreadsheet-ready CSV (UTF-8 with a byte order mark, Khartoum time), up to 10,000. */
  async sessionsCsv(user: AuthUser, id: string, q: UsageHistoryQuery) {
    const sub = await this.subscribers.find(user, id);
    const { from, to } = resolveRange(q);
    const rows = await this.sessionRows(sub.username, from, to, EXPORT_MAX);
    const lines = [csvRow(['Started', 'Stopped', 'Seconds', 'Downloaded bytes', 'Uploaded bytes', 'IP', 'MAC', 'Device', 'Ended because'])];
    // The router counts from its own side: input is what the customer sent, output is what they received.
    for (const r of rows) lines.push(csvRow([formatKhartoum(r.started), formatKhartoum(r.stopped), r.seconds, r.output, r.input, r.ip, r.mac, r.nas, r.cause]));
    return { filename: `sessions-${sub.username}-${from}-${to}.csv`, body: Buffer.from(CSV_BOM + lines.join(''), 'utf8') };
  }

  /** Who used the most in the range: for a provider, every subscriber; for a reseller, their own. */
  async top(user: AuthUser, q: TopUsageQuery) {
    const tenantId = tenantScope(user, q.tenantId);
    const resellerId = resellerScope(user);
    const { from, to } = resolveRange(q);
    const rows = await this.db.$queryRaw<{ id: string; username: string; fullName: string; planCode: string; sessions: number; seconds: string; input: string; output: string }[]>`
      SELECT s.id::text AS id, s.username, s."fullName", p.code AS "planCode",
             sum(x.sessions)::int AS sessions, sum(x.seconds)::text AS seconds, sum(x.inp)::text AS input, sum(x.outp)::text AS output
      FROM (
        SELECT u.username, u.sessions, u.session_seconds AS seconds, u.input_octets AS inp, u.output_octets AS outp
        FROM usage_daily u WHERE u.day BETWEEN ${from}::date AND ${to}::date
        UNION ALL
        SELECT a.username, 1, coalesce(a.acctsessiontime, 0), coalesce(a.acctinputoctets, 0), coalesce(a.acctoutputoctets, 0)
        FROM radacct a
        WHERE a.acctstarttime >= (${from}::date)::timestamp AT TIME ZONE 'Africa/Khartoum'
          AND a.acctstarttime <  ((${to}::date) + 1)::timestamp AT TIME ZONE 'Africa/Khartoum'
          AND NOT EXISTS (SELECT 1 FROM usage_rollup_state r WHERE r.day = (a.acctstarttime AT TIME ZONE 'Africa/Khartoum')::date)
      ) x
      JOIN "Subscriber" s ON s.username = x.username
      JOIN "Plan" p ON p.id = s."planId"
      WHERE s."tenantId" = ${tenantId}::uuid AND s.status <> 'TRASHED'
        AND (${resellerId}::uuid IS NULL OR s."resellerId" = ${resellerId}::uuid)
        AND (${q.planId ?? null}::uuid IS NULL OR s."planId" = ${q.planId ?? null}::uuid)
        AND (${q.groupId ?? null}::uuid IS NULL OR s."groupId" = ${q.groupId ?? null}::uuid)
      GROUP BY s.id, s.username, s."fullName", p.code
      ORDER BY ${q.sort === 'bytes' ? Prisma.sql`sum(x.inp) + sum(x.outp)` : Prisma.sql`sum(x.seconds)`} DESC, s.username
      LIMIT ${q.limit}`;
    return {
      from,
      to,
      sort: q.sort,
      items: rows.map((r, i) => ({
        rank: i + 1, subscriberId: r.id, username: r.username, fullName: r.fullName, planCode: r.planCode, sessions: r.sessions, seconds: Number(r.seconds),
        inputOctets: Number(r.input), outputOctets: Number(r.output), totalBytes: Number(r.input) + Number(r.output),
      })),
    };
  }
}

@Controller('subscribers')
export class SubscriberUsageController {
  constructor(private readonly usage: SubscriberUsageService) {}

  /** Daily traffic for the charts: sessions, online time and bytes per Khartoum day, with totals. Default: the last 30 days. */
  @Can(AccessPolicy, 'seller')
  @Get(':id/usage-history')
  history(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Query({ schema: usageHistorySchema }) query: UsageHistoryQuery) {
    return this.usage.history(user, id, query);
  }

  /** The session history, newest first. */
  @Can(AccessPolicy, 'seller')
  @Get(':id/sessions')
  sessions(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Query({ schema: sessionsSchema }) query: SessionsQuery) {
    return this.usage.sessions(user, id, query);
  }

  /** The session history as a CSV. */
  @Can(AccessPolicy, 'seller')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Cache-Control', 'private, no-store')
  @Get(':id/sessions/export')
  async export(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: string, @Query({ schema: usageHistorySchema }) query: UsageHistoryQuery, @Res({ passthrough: true }) res: Response) {
    const file = await this.usage.sessionsCsv(user, id, query);
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    return new StreamableFile(file.body);
  }
}

@Controller('reports/subscribers')
export class SubscriberUsageReportController {
  constructor(private readonly usage: SubscriberUsageService) {}

  /** The heaviest users of the range, by data or by online time. */
  @Can(AccessPolicy, 'seller')
  @Get('top-usage')
  top(@CurrentUser() user: AuthUser, @Query({ schema: topUsageSchema }) query: TopUsageQuery) {
    return this.usage.top(user, query);
  }
}
