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
  UnauthorizedException,
} from '@nestjs/common';
import { CurrentUser, Public, TokenService } from '@nestjs/authentication';
import { Can } from '@nestjs/authorization';
import { Throttle } from '@nestjs/throttler';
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

  /** A wrong password and an unknown email give the same answer. */
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('login')
  @HttpCode(200)
  async login(@Body({ schema: loginSchema }) body: Login) {
    const user = await this.credentials.verify(body.email, body.password);
    if (!user) throw new UnauthorizedException('Invalid email or password');
    const token = await this.tokens.issue(user.id, { method: 'password' });
    return { accessToken: token.accessToken, expiresIn: token.expiresIn, user };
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
