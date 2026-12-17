import { Body, Controller, Get, Injectable, NotFoundException, Param, Put, Query } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { z } from 'zod';
import { DatabaseService, Prisma, type NasDevice } from '@app/database';
import { ErrorCode, conflict } from '../../common/api-error.js';
import { isUniqueViolation } from '../../common/db-errors.js';
import { khartoumDayEnd, khartoumDayStart } from '../../common/khartoum.js';
import { Owner } from '../../common/owner.decorator.js';
import { Staff } from '../../common/staff.decorator.js';
import { tenantScope, tenantWhere } from '../../common/tenancy/tenant-scope.js';
import { loadEnv } from '../../config/env.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { rangeSchema, resolveRange, type Range } from '../reports/reports.service.js';

const MAX_POINTS = 300;
/** A tunnel counts as up while the hub saw a handshake this recently (WireGuard rekeys about every two minutes while traffic flows). */
const CONNECTED_S = 180;
const STALE_S = 900;
/** The hub writes tunnel state every minute; older than this and it is not reporting. */
const HUB_SILENT_S = 300;

export type TunnelStatus = 'connected' | 'stale' | 'down' | 'never' | 'unknown';

/** Where a tunnel stands, from the hub's last handshake. `unknown` when the hub itself has not reported lately. */
export function tunnelStatus(d: Pick<NasDevice, 'wgHandshakeAt' | 'wgCheckedAt'>, now = new Date()): TunnelStatus {
  if (!d.wgCheckedAt || (now.getTime() - d.wgCheckedAt.getTime()) / 1000 > HUB_SILENT_S) return 'unknown';
  if (!d.wgHandshakeAt) return 'never';
  const age = (now.getTime() - d.wgHandshakeAt.getTime()) / 1000;
  return age <= CONNECTED_S ? 'connected' : age <= STALE_S ? 'stale' : 'down';
}

export const monitorQuerySchema = z.object({ hours: z.coerce.number().int().min(1).max(168).default(24) });
export const vpnQuerySchema = z.object({ tenantId: z.uuid().optional(), status: z.enum(['connected', 'stale', 'down', 'never', 'unknown']).optional() });
export const remoteAccessSchema = z.object({ enabled: z.boolean(), /** How long remote access stays on; it switches itself off after this. */ minutes: z.number().int().min(5).max(480).default(60) });
export type RemoteAccess = z.infer<typeof remoteAccessSchema>;
const idSchema = z.coerce.number().int().positive();

@Injectable()
export class NasMonitoringService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  private async find(user: AuthUser, id: number): Promise<NasDevice> {
    const d = await this.db.nasDevice.findFirst({ where: { id, ...tenantWhere(user) } });
    if (!d) throw new NotFoundException('Device not found');
    return d;
  }

  /** A device's probe history over the last `hours`: the points for a graph (at most 300) and how the device did. */
  async monitor(user: AuthUser, id: number, hours: number) {
    const d = await this.find(user, id);
    const since = new Date(Date.now() - hours * 3_600_000);
    const rows = await this.db.nasProbeSample.findMany({ where: { nasId: d.id, at: { gte: since } }, orderBy: { at: 'asc' } });
    const ok = rows.filter((r) => r.ok);
    const cpu = ok.map((r) => r.cpuLoad).filter((c): c is number => c !== null);
    const step = Math.max(1, Math.ceil(rows.length / MAX_POINTS));
    let failing = 0;
    for (let i = rows.length - 1; i >= 0 && !rows[i]!.ok; i--) failing++;
    const lastFailure = [...rows].reverse().find((r) => !r.ok) ?? null;
    return {
      deviceId: d.id,
      shortname: d.shortname,
      hours,
      points: rows.filter((_, i) => i % step === 0 || i === rows.length - 1).map((r) => ({ at: r.at, ok: r.ok, cpuLoad: r.cpuLoad, uptimeSeconds: r.uptimeSeconds })),
      summary: {
        samples: rows.length,
        availabilityPct: rows.length ? Math.round((ok.length / rows.length) * 1000) / 10 : null,
        avgCpu: cpu.length ? Math.round(cpu.reduce((a, b) => a + b, 0) / cpu.length) : null,
        maxCpu: cpu.length ? Math.max(...cpu) : null,
        consecutiveFailures: failing,
        lastFailureAt: lastFailure?.at ?? null,
        lastError: lastFailure?.error ?? null,
        // A drop in uptime between samples is a reboot.
        reboots: ok.reduce((n, r, i) => (i > 0 && r.uptimeSeconds !== null && ok[i - 1]!.uptimeSeconds !== null && r.uptimeSeconds < ok[i - 1]!.uptimeSeconds! ? n + 1 : n), 0),
      },
    };
  }

  /** The WireGuard tunnels as the hub sees them, with the remote-access state of each router. */
  async vpn(user: AuthUser, q: z.infer<typeof vpnQuerySchema>) {
    const rows = await this.db.nasDevice.findMany({ where: { ...tenantWhere(user, q.tenantId), isActive: true }, orderBy: { id: 'asc' } });
    const now = new Date();
    const items = rows
      .map((d) => ({
        id: d.id,
        shortname: d.shortname,
        tunnelIp: d.tunnelIp,
        status: tunnelStatus(d, now),
        lastHandshakeAt: d.wgHandshakeAt,
        handshakeAgeSeconds: d.wgHandshakeAt ? Math.max(0, Math.round((now.getTime() - d.wgHandshakeAt.getTime()) / 1000)) : null,
        rxBytes: d.wgRxBytes === null ? null : Number(d.wgRxBytes),
        txBytes: d.wgTxBytes === null ? null : Number(d.wgTxBytes),
        checkedAt: d.wgCheckedAt,
        remoteAccess: this.presentRemote(d, now),
      }))
      .filter((i) => !q.status || i.status === q.status);
    const count = (s: TunnelStatus) => items.filter((i) => i.status === s).length;
    return { total: items.length, connected: count('connected'), stale: count('stale'), down: count('down'), never: count('never'), unknown: count('unknown'), items };
  }

  /** Customer traffic per device and per day over a period (Khartoum days), from accounting. `inputOctets` is what customers uploaded. */
  async networkUsage(user: AuthUser, q: Range) {
    const tenantId = tenantScope(user, q.tenantId);
    const { from, to } = resolveRange(q);
    const start = khartoumDayStart(from);
    const end = khartoumDayEnd(to);
    const [devices, days] = await Promise.all([
      this.db.$queryRaw<{ id: number; shortname: string; sessions: number; users: number; seconds: string; input: string; output: string }[]>(Prisma.sql`
        SELECT n.id, n.shortname, count(*)::int AS sessions, count(DISTINCT a.username)::int AS users,
               coalesce(sum(a.acctsessiontime), 0)::text AS seconds, coalesce(sum(a.acctinputoctets), 0)::text AS input, coalesce(sum(a.acctoutputoctets), 0)::text AS output
        FROM radacct a JOIN nas n ON n.nasname = host(a.nasipaddress)
        WHERE n."tenantId" = ${tenantId}::uuid AND a.acctstarttime >= ${start} AND a.acctstarttime < ${end}
        GROUP BY n.id, n.shortname ORDER BY coalesce(sum(a.acctinputoctets), 0) + coalesce(sum(a.acctoutputoctets), 0) DESC`),
      this.db.$queryRaw<{ day: string; sessions: number; input: string; output: string }[]>(Prisma.sql`
        SELECT (((a.acctstarttime AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Khartoum')::date)::text AS day, count(*)::int AS sessions,
               coalesce(sum(a.acctinputoctets), 0)::text AS input, coalesce(sum(a.acctoutputoctets), 0)::text AS output
        FROM radacct a JOIN nas n ON n.nasname = host(a.nasipaddress)
        WHERE n."tenantId" = ${tenantId}::uuid AND a.acctstarttime >= ${start} AND a.acctstarttime < ${end}
        GROUP BY 1 ORDER BY 1`),
    ]);
    const num = (s: string) => Number(s);
    return {
      from,
      to,
      totals: { sessions: devices.reduce((n, d) => n + d.sessions, 0), inputOctets: devices.reduce((n, d) => n + num(d.input), 0), outputOctets: devices.reduce((n, d) => n + num(d.output), 0) },
      devices: devices.map((d) => ({ id: d.id, shortname: d.shortname, sessions: d.sessions, users: d.users, seconds: num(d.seconds), inputOctets: num(d.input), outputOctets: num(d.output) })),
      days: days.map((d) => ({ day: d.day, sessions: d.sessions, inputOctets: num(d.input), outputOctets: num(d.output) })),
    };
  }

  private presentRemote(d: NasDevice, now = new Date()) {
    const env = loadEnv();
    const on = d.winboxPort !== null && d.winboxUntil !== null && d.winboxUntil > now;
    return {
      configured: !!env.WINBOX_PUBLIC_HOST,
      enabled: on,
      host: on ? (env.WINBOX_PUBLIC_HOST ?? null) : null,
      port: on ? d.winboxPort : null,
      address: on && env.WINBOX_PUBLIC_HOST ? `${env.WINBOX_PUBLIC_HOST}:${d.winboxPort}` : null,
      until: on ? d.winboxUntil : null,
      remainingSeconds: on ? Math.round((d.winboxUntil!.getTime() - now.getTime()) / 1000) : 0,
    };
  }

  async remoteAccess(user: AuthUser, id: number) {
    return this.presentRemote(await this.find(user, id));
  }

  /**
   * Switches Winbox access from the internet on for a router, for a while, or off. The hub opens a port for it (the same port each time)
   * within a minute and closes it when the time is up. The router must accept Winbox (port 8291) from the hub's tunnel address.
   */
  async setRemoteAccess(user: AuthUser, id: number, input: RemoteAccess) {
    const d = await this.find(user, id);
    const env = loadEnv();
    if (input.enabled && !env.WINBOX_PUBLIC_HOST) throw conflict(ErrorCode.REMOTE_ACCESS_NOT_CONFIGURED, 'Remote access is not set up on this server (WINBOX_PUBLIC_HOST)');
    if (input.enabled && !d.isActive) throw conflict(ErrorCode.DEVICE_INACTIVE, 'This device is switched off');
    if (env.WINBOX_PORT_MIN > env.WINBOX_PORT_MAX) throw conflict(ErrorCode.REMOTE_ACCESS_NOT_CONFIGURED, 'The Winbox port range is wrong');
    const until = input.enabled ? new Date(Date.now() + input.minutes * 60_000) : null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const row = await this.db.$transaction(async (tx) => {
          let port = d.winboxPort;
          if (input.enabled && port === null) {
            const used = new Set((await tx.nasDevice.findMany({ where: { winboxPort: { not: null } }, select: { winboxPort: true } })).map((r) => r.winboxPort!));
            // Start at a random place in the range so two requests at once seldom pick the same port; the unique index decides if they do.
            const span = env.WINBOX_PORT_MAX - env.WINBOX_PORT_MIN + 1;
            const offset = Math.floor(Math.random() * span);
            for (let i = 0; i < span && port === null; i++) {
              const candidate = env.WINBOX_PORT_MIN + ((offset + i) % span);
              if (!used.has(candidate)) port = candidate;
            }
            if (port === null) throw conflict(ErrorCode.REMOTE_ACCESS_NO_PORT, 'Every remote access port is taken');
          }
          const updated = await tx.nasDevice.update({ where: { id: d.id }, data: { winboxPort: port, winboxUntil: until } });
          await this.audit.record({ tenantId: d.tenantId, actor: user.id, action: input.enabled ? 'nas.remote-access-on' : 'nas.remote-access-off', entity: 'NasDevice', entityId: String(d.id), meta: { shortname: d.shortname, ...(until ? { until: until.toISOString() } : {}) } }, tx);
          return updated;
        });
        return this.presentRemote(row);
      } catch (e) {
        if (!isUniqueViolation(e)) throw e; // another request took the same port: try again
      }
    }
    throw conflict(ErrorCode.REMOTE_ACCESS_NO_PORT, 'Could not reserve a port; try again');
  }
}

@Controller()
export class NasMonitoringController {
  constructor(private readonly monitoring: NasMonitoringService) {}

  @Staff('devices.manage')
  @Get('nas/:id/monitor')
  monitor(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: number, @Query({ schema: monitorQuerySchema }) q: z.infer<typeof monitorQuerySchema>) {
    return this.monitoring.monitor(user, id, q.hours);
  }

  @Staff('devices.manage')
  @Get('nas/:id/remote-access')
  remoteAccess(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: number) {
    return this.monitoring.remoteAccess(user, id);
  }

  /** Only the platform owner opens a router to the internet. */
  @Owner()
  @Put('nas/:id/remote-access')
  setRemoteAccess(@CurrentUser() user: AuthUser, @Param('id', { schema: idSchema }) id: number, @Body({ schema: remoteAccessSchema }) body: RemoteAccess) {
    return this.monitoring.setRemoteAccess(user, id, body);
  }

  @Staff('devices.manage')
  @Get('monitoring/vpn')
  vpn(@CurrentUser() user: AuthUser, @Query({ schema: vpnQuerySchema }) q: z.infer<typeof vpnQuerySchema>) {
    return this.monitoring.vpn(user, q);
  }

  @Staff('reports.view')
  @Get('monitoring/network')
  network(@CurrentUser() user: AuthUser, @Query({ schema: rangeSchema }) q: Range) {
    return this.monitoring.networkUsage(user, q);
  }
}
