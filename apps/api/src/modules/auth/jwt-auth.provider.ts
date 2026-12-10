import { Injectable } from '@nestjs/common';
import { AuthenticationRegistry, JwtBearerProvider, type JwtClaims } from '@nestjs/authentication';
import type { AuthUser } from './auth-user.js';
import { UsersRepository } from './users.repository.js';

/** Bearer tokens. Roles come from the database on every request, never from the token. */
@Injectable()
export class JwtAuth extends JwtBearerProvider<AuthUser> {
  constructor(
    private readonly users: UsersRepository,
    registry: AuthenticationRegistry,
  ) {
    super();
    registry.registerProvider(this, { order: 1 });
  }

  async validate(claims: JwtClaims): Promise<AuthUser | null> {
    const { sub, jti } = claims;
    if (!sub) return null;
    // A signed-out token stops working at once, though it has not expired.
    if (jti && (await this.users.isTokenRevoked(jti))) return null;
    const user = await this.users.findActiveById(sub);
    if (!user || claims.imp === undefined) return user;
    return this.impersonated(user, claims);
  }

  /**
   * The platform owner working as another user. It holds only while the owner is still an active super admin who may act on that
   * provider, and for the short time the session was given (the token itself may be valid longer; this is the real limit).
   */
  private async impersonated(user: AuthUser, claims: JwtClaims): Promise<AuthUser | null> {
    const { imp, imp_exp: until, ro } = claims;
    if (typeof imp !== 'string' || typeof until !== 'number' || Date.now() / 1000 >= until) return null;
    if (user.role === 'SUPER_ADMIN' || !user.tenantId) return null;
    const owner = await this.users.findActiveById(imp);
    if (!owner || owner.role !== 'SUPER_ADMIN' || !owner.tenantIds?.includes(user.tenantId)) return null;
    return { ...user, impersonatedBy: owner.id, readOnly: ro !== false };
  }
}
