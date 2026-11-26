import { randomBytes } from 'node:crypto';
import { ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { CryptoService } from '@app/crypto';
import { DatabaseService, type NasDevice, type Prisma } from '@app/database';
import { isUniqueViolation } from '../../common/db-errors.js';
import { tenantScope } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import type { CreateNas, ListNas, UpdateNas } from './nas.schemas.js';

/** A device as the API returns it. Neither the RADIUS secret nor the router password is ever included. */
export function presentNas(n: NasDevice) {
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
    lastSeenAt: n.lastSeenAt,
    isActive: n.isActive,
  };
}

/** A fresh RADIUS shared secret: 24 URL-safe characters (144 bits). */
export const newRadiusSecret = () => randomBytes(18).toString('base64url');

@Injectable()
export class NasService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly crypto: CryptoService,
  ) {}

  /** Registers a device. The RADIUS secret is in this response only: configure it on the router now. */
  async create(user: AuthUser, input: CreateNas) {
    const tenantId = tenantScope(user, input.tenantId);
    const apiPassEnc = input.apiPassword ? this.encrypt(input.apiPassword) : null;
    const secret = newRadiusSecret();
    try {
      return await this.db.$transaction(async (tx) => {
        const nas = await tx.nasDevice.create({
          data: {
            tenantId,
            nasname: input.tunnelIp, // FreeRADIUS matches the packet's source address against this
            tunnelIp: input.tunnelIp,
            shortname: input.shortname,
            secret,
            wgPublicKey: input.wgPublicKey,
            description: input.description ?? null,
            apiUser: input.apiUser ?? null,
            apiPassEnc,
            apiPort: input.apiPort,
          },
        });
        await this.audit.record({ tenantId, actor: user.id, action: 'nas.create', entity: 'NasDevice', entityId: String(nas.id), meta: { tunnelIp: nas.tunnelIp, shortname: nas.shortname } }, tx);
        return { ...presentNas(nas), radiusSecret: secret, note: 'FreeRADIUS reads devices when it starts or reloads; the secret is shown only now.' };
      });
    } catch (e) {
      if (isUniqueViolation(e, 'wgPublicKey')) throw new ConflictException('This WireGuard key is already registered');
      if (isUniqueViolation(e)) throw new ConflictException(`A device with address ${input.tunnelIp} already exists`);
      throw e;
    }
  }

  async list(user: AuthUser, q: ListNas) {
    const where: Prisma.NasDeviceWhereInput = user.role === 'SUPER_ADMIN' && !q.tenantId ? {} : { tenantId: tenantScope(user, q.tenantId) };
    const rows = await this.db.nasDevice.findMany({ where, orderBy: [{ shortname: 'asc' }, { id: 'asc' }] });
    return rows.map(presentNas);
  }

  async get(user: AuthUser, id: number) {
    return presentNas(await this.find(user, id));
  }

  async update(user: AuthUser, id: number, changes: UpdateNas) {
    const existing = await this.find(user, id);
    const { apiPassword, ...rest } = changes;
    const data: Prisma.NasDeviceUpdateInput = { ...rest };
    if (apiPassword !== undefined) data.apiPassEnc = apiPassword === null ? null : this.encrypt(apiPassword);
    try {
      return await this.db.$transaction(async (tx) => {
        const nas = await tx.nasDevice.update({ where: { id }, data });
        await this.audit.record({ tenantId: existing.tenantId, actor: user.id, action: 'nas.update', entity: 'NasDevice', entityId: String(id), meta: { changed: Object.keys(changes) } }, tx);
        return presentNas(nas);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new ConflictException('This WireGuard key is already registered');
      throw e;
    }
  }

  /** Replaces the RADIUS secret (a router was lost or reset). Shown once, like at creation. */
  async rotateSecret(user: AuthUser, id: number) {
    const existing = await this.find(user, id);
    const secret = newRadiusSecret();
    await this.db.$transaction(async (tx) => {
      await tx.nasDevice.update({ where: { id }, data: { secret } });
      await this.audit.record({ tenantId: existing.tenantId, actor: user.id, action: 'nas.rotate-secret', entity: 'NasDevice', entityId: String(id) }, tx);
    });
    return { id, radiusSecret: secret };
  }

  async find(user: AuthUser, id: number): Promise<NasDevice> {
    const nas = await this.db.nasDevice.findFirst({ where: { id, ...(user.role === 'SUPER_ADMIN' ? {} : { tenantId: user.tenantId ?? '' }) } });
    if (!nas) throw new NotFoundException('Device not found');
    return nas;
  }

  private encrypt(plain: string): string {
    if (!this.crypto.isConfigured) throw new ServiceUnavailableException('Storing device passwords is not configured on this server');
    return this.crypto.encrypt(plain);
  }
}
