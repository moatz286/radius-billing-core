import { randomBytes } from 'node:crypto';
import { ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { CryptoService } from '@app/crypto';
import { DatabaseService, Prisma, type NasDevice } from '@app/database';
import { conflict, ErrorCode } from '../../common/api-error.js';
import { isUniqueViolation } from '../../common/db-errors.js';
import { tenantScope, tenantWhere } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { loadEnv } from '../../config/env.js';
import { tunnelStatus } from './nas-monitoring.js';
import { deviceHealth, type DeviceStatus, type Health } from './device-health.js';
import { DEFAULT_API_USER, hubPeers, isRouterAdmin, newWireguardKeys, nextTunnelIp, routerScript, type ProvisionSettings } from './provision.js';
import type { CreateNas, ListNas, SummaryNas, UpdateNas } from './nas.schemas.js';
import { TenantLimitsService } from '../tenant-limits/tenant-limits.js';

/** What the router set-up script needs from the server's settings. */
export function provisionSettings(env: Pick<ReturnType<typeof loadEnv>, 'WG_HUB_PUBLIC_KEY' | 'WG_HUB_ENDPOINT' | 'WG_HUB_TUNNEL_IP' | 'RADIUS_SERVER_TUNNEL_IP'> = loadEnv()): ProvisionSettings {
  return { hubPublicKey: env.WG_HUB_PUBLIC_KEY, hubEndpoint: env.WG_HUB_ENDPOINT, hubTunnelIp: env.WG_HUB_TUNNEL_IP, radiusTunnelIp: env.RADIUS_SERVER_TUNNEL_IP };
}

interface Activity {
  lastAccountingAt: Date | null;
  openSessions: number;
  failedCommands: number;
}

const latest = (a: Date | null, b: Date | null) => (a && b ? (a > b ? a : b) : (a ?? b));

/** A device as the API returns it. Neither the RADIUS secret nor the router password is ever included. */
export function presentNas(n: NasDevice, live?: { health: Health } & Activity, groupName: string | null = null) {
  return {
    id: n.id,
    tenantId: n.tenantId,
    shortname: n.shortname,
    tunnelIp: n.tunnelIp,
    wgPublicKey: n.wgPublicKey,
    description: n.description,
    apiUser: n.apiUser,
    hasApiPassword: n.apiPassEnc !== null,
    apiPort: n.apiPort,
    // The later of the last good probe and the last accounting packet, so a router with no API login still has one.
    lastSeenAt: latest(n.lastSeenAt, live?.lastAccountingAt ?? null),
    isActive: n.isActive,
    groupId: n.groupId,
    groupName: n.groupId ? groupName : null,
    latitude: n.latitude,
    longitude: n.longitude,
    address: n.address,
    ...(live && {
      health: live.health,
      lastAccountingAt: live.lastAccountingAt,
      openSessions: live.openSessions,
      failedCommands: live.failedCommands,
      probe: { at: n.lastProbeAt, ok: n.probeOk, error: n.probeError, version: n.rosVersion, board: n.boardName, uptimeSeconds: n.uptimeSeconds, cpuLoad: n.cpuLoad },
    }),
  };
}

/** A fresh RADIUS shared secret: 24 URL-safe characters (144 bits). */
export const newRadiusSecret = () => randomBytes(18).toString('base64url');

@Injectable()
export class NasService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly limits: TenantLimitsService,
    private readonly crypto: CryptoService,
  ) {}

  /** Registers a device. The RADIUS secret is in this response only: configure it on the router now. */
  async create(user: AuthUser, input: CreateNas) {
    // Two routers added at once can pick the same free address; the unique index refuses one, which picks again.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.createOnce(user, input);
      } catch (e) {
        const keyTaken = isUniqueViolation(e, 'wgPublicKey');
        if (!isUniqueViolation(e) || keyTaken || input.tunnelIp || attempt >= 9) {
          if (keyTaken) throw new ConflictException('This WireGuard key is already registered');
          if (isUniqueViolation(e)) throw new ConflictException('A device with this address already exists');
          throw e;
        }
      }
    }
  }

  private async createOnce(user: AuthUser, input: CreateNas) {
    const tenantId = tenantScope(user, input.tenantId);
    await this.limits.assertRoom(tenantId, 'servers', 1);
    // With no password given the server makes one: the script carries it, so nobody has to copy it by hand.
    const apiPassword = input.apiPassword ?? (this.crypto.isConfigured ? newRadiusSecret() : undefined);
    const apiUser = input.apiUser ?? (apiPassword ? DEFAULT_API_USER : undefined);
    const apiPassEnc = apiPassword ? this.encrypt(apiPassword) : null;
    if (input.groupId) await this.groupOf(tenantId, input.groupId);
    const secret = newRadiusSecret();
    const keys = input.wgPublicKey ? null : newWireguardKeys();
    const wgPublicKey = input.wgPublicKey ?? keys!.publicKey;
    const tunnelIp = input.tunnelIp ?? nextTunnelIp((await this.db.nasDevice.findMany({ select: { tunnelIp: true } })).map((d) => d.tunnelIp));
    if (!tunnelIp) throw new ConflictException('No free tunnel address is left');
    return await this.db.$transaction(async (tx) => {
      const nas = await tx.nasDevice.create({
        data: {
          tenantId,
          nasname: tunnelIp, // FreeRADIUS matches the packet's source address against this
          tunnelIp,
          shortname: input.shortname,
          secret,
          wgPublicKey,
          description: input.description ?? null,
          apiUser: apiUser ?? null,
          apiPassEnc,
          apiPort: input.apiPort,
          groupId: input.groupId ?? null,
          latitude: input.latitude ?? null,
          longitude: input.longitude ?? null,
          address: input.address ?? null,
        },
      });
      await this.audit.record({ tenantId, actor: user.id, action: 'nas.create', entity: 'NasDevice', entityId: String(nas.id), meta: { tunnelIp: nas.tunnelIp, shortname: nas.shortname } }, tx);
      const { script, missing } = routerScript(nas, provisionSettings(), { radiusSecret: secret, privateKey: keys?.privateKey, apiPassword });
      return { ...presentNas(nas, (await this.activity([nas])).get(nas.id)!, await this.groupName(nas)), radiusSecret: secret, routerosScript: script, missingSettings: missing, note: 'FreeRADIUS reads devices when it starts or reloads; the secret is shown only now.' };
    });
  }

  async list(user: AuthUser, q: ListNas) {
    const where: Prisma.NasDeviceWhereInput = tenantWhere(user, q.tenantId);
    if (q.groupId) where.groupId = q.groupId;
    if (q.ungrouped) where.groupId = null;
    if (q.q) {
      where.OR = [
        { shortname: { contains: q.q, mode: 'insensitive' } },
        { tunnelIp: { contains: q.q } },
        { description: { contains: q.q, mode: 'insensitive' } },
      ];
    }
    const rows = await this.db.nasDevice.findMany({ where, orderBy: [{ shortname: 'asc' }, { id: 'asc' }] });
    const live = await this.activity(rows);
    const names = await this.groupNames(rows);
    return rows.filter((n) => !q.status || live.get(n.id)!.health.status === q.status).map((n) => presentNas(n, live.get(n.id)!, n.groupId ? (names.get(n.groupId) ?? null) : null));
  }

  /** The devices that have a place on the map, with what a marker needs: where, how it is, and how busy. */
  async map(user: AuthUser, q: ListNas) {
    const all = await this.list(user, q);
    const placed = all.filter((d) => d.latitude !== null && d.longitude !== null);
    return {
      devices: placed.map((d) => ({ id: d.id, shortname: d.shortname, latitude: d.latitude, longitude: d.longitude, address: d.address, groupId: d.groupId, groupName: d.groupName, isActive: d.isActive, health: d.health, openSessions: d.openSessions })),
      /** Devices with no coordinates yet, so the screen can say how many are missing. */
      unplaced: all.length - placed.length,
    };
  }

  private async groupNames(rows: NasDevice[]): Promise<Map<string, string>> {
    const ids = [...new Set(rows.flatMap((r) => (r.groupId ? [r.groupId] : [])))];
    const groups = ids.length ? await this.db.nasGroup.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : [];
    return new Map(groups.map((g) => [g.id, g.name]));
  }

  private async groupName(nas: NasDevice): Promise<string | null> {
    return nas.groupId ? ((await this.groupNames([nas])).get(nas.groupId) ?? null) : null;
  }

  private async groupOf(tenantId: string, groupId: string) {
    if (!(await this.db.nasGroup.findFirst({ where: { id: groupId, tenantId }, select: { id: true } }))) throw new NotFoundException('Group not found');
  }

  /** How many devices are in each health state, and how many sessions are open across them. */
  async summary(user: AuthUser, q: SummaryNas) {
    const where: Prisma.NasDeviceWhereInput = tenantWhere(user, q.tenantId);
    const rows = await this.db.nasDevice.findMany({ where });
    const live = await this.activity(rows);
    const byStatus: Record<DeviceStatus, number> = { online: 0, degraded: 0, offline: 0, unknown: 0, disabled: 0 };
    let openSessions = 0;
    for (const n of rows) {
      const l = live.get(n.id)!;
      byStatus[l.health.status]++;
      openSessions += l.openSessions;
    }
    return { total: rows.length, ...byStatus, openSessions };
  }

  /**
   * Removes a device. Refused while customers are online through it (they would lose the session without a disconnect).
   * Its tunnel peer and RADIUS client go within about a minute, as when it is switched off.
   */
  async remove(user: AuthUser, id: number) {
    const nas = await this.find(user, id);
    const { openSessions } = (await this.activity([nas])).get(nas.id)!;
    if (openSessions > 0) throw conflict(ErrorCode.DEVICE_HAS_OPEN_SESSIONS, `${openSessions} sessions are open on this device`, { openSessions });
    await this.db.$transaction(async (tx) => {
      await tx.nasDevice.delete({ where: { id } });
      await this.audit.record({ tenantId: nas.tenantId, actor: user.id, action: 'nas.delete', entity: 'NasDevice', entityId: String(id), meta: { tunnelIp: nas.tunnelIp, shortname: nas.shortname } }, tx);
    });
    return { deleted: true };
  }

  async get(user: AuthUser, id: number) {
    const nas = await this.find(user, id);
    return presentNas(nas, (await this.activity([nas])).get(nas.id)!, await this.groupName(nas));
  }

  /** The set-up script for a device. The RADIUS secret is not in it (it is shown once, when made or rotated). */
  async provision(user: AuthUser, id: number) {
    const nas = await this.find(user, id);
    const { script, missing } = routerScript(nas, provisionSettings());
    return { routerosScript: script, missingSettings: missing };
  }

  /**
   * The hub's side: one WireGuard peer per active router. The hub is one machine for the whole platform, so with no
   * `tenantId` every provider's routers are listed (leaving some out would cut them off); `tenantId` narrows it to one of
   * the caller's own providers.
   */
  async hubPeersText(user: AuthUser, tenantId?: string): Promise<string> {
    const devices = await this.db.nasDevice.findMany({ where: { isActive: true, ...(tenantId ? { tenantId: tenantScope(user, tenantId) } : {}) }, orderBy: { id: 'asc' }, select: { shortname: true, tunnelIp: true, wgPublicKey: true } });
    return hubPeers(devices);
  }

  /** Health inputs for many devices in two queries: newest accounting and open sessions, failed commands. */
  private async activity(rows: NasDevice[]): Promise<Map<number, { health: Health } & Activity>> {
    const out = new Map<number, { health: Health } & Activity>();
    if (rows.length === 0) return out;
    const now = new Date();
    const ips = [...new Set(rows.map((r) => r.nasname))];
    const acct = await this.db.$queryRaw<{ ip: string; last: Date | null; open: number }[]>(Prisma.sql`
      SELECT host(nasipaddress) AS ip,
             max(coalesce(acctupdatetime, acctstarttime)) AS last,
             (count(*) FILTER (WHERE acctstoptime IS NULL AND coalesce(acctupdatetime, acctstarttime) > now() - interval '2 hours'))::int AS open
      FROM radacct
      WHERE acctstarttime > now() - interval '7 days' AND host(nasipaddress) IN (${Prisma.join(ips)})
      GROUP BY 1`);
    const failed = await this.db.sessionCommand.groupBy({
      by: ['nasIp'],
      where: { nasIp: { in: ips }, status: 'FAILED', createdAt: { gt: new Date(now.getTime() - 3_600_000) } },
      _count: { _all: true },
    });
    const accountingOf = new Map(acct.map((a) => [a.ip, a]));
    const failedOf = new Map(failed.map((f) => [f.nasIp, f._count._all]));
    for (const n of rows) {
      const a = accountingOf.get(n.nasname);
      const act: Activity = { lastAccountingAt: a?.last ?? null, openSessions: a?.open ?? 0, failedCommands: failedOf.get(n.nasname) ?? 0 };
      out.set(n.id, {
        ...act,
        health: deviceHealth({ now, isActive: n.isActive, tunnel: tunnelStatus(n, now), probe: { at: n.lastProbeAt, ok: n.probeOk, cpuLoad: n.cpuLoad, error: n.probeError }, lastAccountingAt: act.lastAccountingAt, failedCommands: act.failedCommands }),
      });
    }
    return out;
  }

  async update(user: AuthUser, id: number, changes: UpdateNas) {
    const existing = await this.find(user, id);
    const { apiPassword, ...rest } = changes;
    if (rest.groupId) await this.groupOf(existing.tenantId, rest.groupId);
    const data: Prisma.NasDeviceUncheckedUpdateInput = { ...rest };
    if (apiPassword !== undefined) data.apiPassEnc = apiPassword === null ? null : this.encrypt(apiPassword);
    try {
      const nas = await this.db.$transaction(async (tx) => {
        const updated = await tx.nasDevice.update({ where: { id }, data });
        await this.audit.record({ tenantId: existing.tenantId, actor: user.id, action: 'nas.update', entity: 'NasDevice', entityId: String(id), meta: { changed: Object.keys(changes) } }, tx);
        return updated;
      });
      return presentNas(nas, (await this.activity([nas])).get(nas.id)!, await this.groupName(nas));
    } catch (e) {
      if (isUniqueViolation(e)) throw new ConflictException('This WireGuard key is already registered');
      throw e;
    }
  }

  /**
   * Replaces the RADIUS secret (a router was lost or reset). Shown once, like at creation. The API login the server looks after gets a
   * new password with it, and takes the place of a missing one or of the router's own `admin`, so pasting this script repairs both.
   * A login the operator chose is left as it is.
   */
  async rotateSecret(user: AuthUser, id: number) {
    const existing = await this.find(user, id);
    const secret = newRadiusSecret();
    const ours = !existing.apiUser || !existing.apiPassEnc || isRouterAdmin(existing.apiUser) || existing.apiUser === DEFAULT_API_USER;
    const apiPassword = ours && this.crypto.isConfigured ? newRadiusSecret() : undefined;
    const apiUser = apiPassword && (!existing.apiUser || isRouterAdmin(existing.apiUser)) ? DEFAULT_API_USER : existing.apiUser;
    await this.db.$transaction(async (tx) => {
      await tx.nasDevice.update({ where: { id }, data: { secret, apiUser, ...(apiPassword && { apiPassEnc: this.encrypt(apiPassword) }) } });
      await this.audit.record({ tenantId: existing.tenantId, actor: user.id, action: 'nas.rotate-secret', entity: 'NasDevice', entityId: String(id) }, tx);
    });
    const { script, missing } = routerScript({ ...existing, apiUser }, provisionSettings(), { radiusSecret: secret, apiPassword });
    return { id, radiusSecret: secret, routerosScript: script, missingSettings: missing };
  }

  async find(user: AuthUser, id: number): Promise<NasDevice> {
    const nas = await this.db.nasDevice.findFirst({ where: { id, ...tenantWhere(user) } });
    if (!nas) throw new NotFoundException('Device not found');
    return nas;
  }

  private encrypt(plain: string): string {
    if (!this.crypto.isConfigured) throw new ServiceUnavailableException('Storing device passwords is not configured on this server');
    return this.crypto.encrypt(plain);
  }
}
