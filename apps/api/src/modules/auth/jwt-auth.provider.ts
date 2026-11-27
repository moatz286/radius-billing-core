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

  async validate({ sub, jti }: JwtClaims): Promise<AuthUser | null> {
    if (!sub) return null;
    // A signed-out token stops working at once, though it has not expired.
    if (jti && (await this.users.isTokenRevoked(jti))) return null;
    return this.users.findActiveById(sub);
  }
}
