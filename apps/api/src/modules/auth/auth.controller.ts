import { timingSafeEqual } from 'node:crypto';
import {
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { CurrentUser, Public, TokenService } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { loadEnv } from '../../config/env.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from './auth-user.js';
import { bootstrapSchema, loginSchema, type Bootstrap, type Login } from './auth.schemas.js';
import { CredentialsService } from './credentials.service.js';
import { UsersRepository } from './users.repository.js';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly credentials: CredentialsService,
    private readonly tokens: TokenService,
    private readonly users: UsersRepository,
    private readonly audit: AuditService,
  ) {}

  /**
   * A wrong password and an unknown email give the same answer.
   *
   * Response: `accessToken` (send it as `Authorization: Bearer <token>`), `tokenType` ("Bearer"),
   * `expiresIn` in **seconds** from now (OAuth's `expires_in`), `expiresAt` the same moment as an ISO
   * time, and the signed-in `user`. There is no refresh token: sign in again when it expires.
   */
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('login')
  @HttpCode(200)
  async login(@Body({ schema: loginSchema }) body: Login) {
    const user = await this.credentials.verify(body.email, body.password);
    if (!user) throw new UnauthorizedException('Invalid email or password');
    const token = await this.tokens.issue(user.id, { method: 'password' });
    return {
      accessToken: token.accessToken,
      tokenType: 'Bearer' as const,
      expiresIn: token.expiresIn,
      expiresAt: new Date(Date.now() + token.expiresIn * 1000).toISOString(),
      user,
    };
  }

  /**
   * Signs out: the token presented here stops working at once, on every device that holds it. Other tokens
   * of the same user (a different browser, a phone) are not affected. Revoking is remembered only until
   * the token would have expired.
   */
  @Can.Anyone()
  @Post('logout')
  @HttpCode(200)
  async logout(@CurrentUser() user: AuthUser, @Req() req: Request) {
    const claims = decodeBearerClaims(req.headers.authorization);
    // The guard has already verified the signature and expiry: this only reads the claims back.
    if (claims?.jti && claims.exp) await this.users.revokeToken(claims.jti, user.id, new Date(claims.exp * 1000));
    await this.audit.record({ tenantId: user.tenantId, actor: user.id, action: 'auth.logout', entity: 'User', entityId: user.id });
    return { revoked: true };
  }

  @Can.Anyone()
  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return user;
  }

  /**
   * Creates the first super admin. Closed unless BOOTSTRAP_TOKEN is set, and
   * closed for good once a super admin exists.
   */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('bootstrap')
  async bootstrap(
    @Headers('x-bootstrap-token') provided: string | undefined,
    @Body({ schema: bootstrapSchema }) body: Bootstrap,
  ) {
    const expected = loadEnv().BOOTSTRAP_TOKEN;
    if (!expected) throw new NotFoundException();
    const a = Buffer.from(provided ?? '');
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new UnauthorizedException();
    if ((await this.users.countSuperAdmins()) > 0) throw new ConflictException('A super admin already exists');
    const user = await this.users.createSuperAdmin(body.email, await this.credentials.hash(body.password));
    await this.audit.record({ tenantId: null, actor: 'system', action: 'bootstrap.super-admin', entity: 'User', entityId: user.id });
    return { id: user.id, email: user.email };
  }
}

/** The claims of the bearer token on a request, read without verifying (the guard already did). */
function decodeBearerClaims(header: string | undefined): { jti?: string; exp?: number } | null {
  const token = header?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const payload = token?.split('.')[1];
  if (!payload) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { jti?: string; exp?: number };
  } catch {
    return null;
  }
}
