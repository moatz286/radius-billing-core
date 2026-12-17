import { Body, CallHandler, Controller, ExecutionContext, ForbiddenException, HttpCode, Injectable, NestInterceptor, NotFoundException, Param, Post } from '@nestjs/common';
import { CurrentUser, TokenService } from '@nestjs/authentication';
import type { Request } from 'express';
import { tap } from 'rxjs';
import { z } from 'zod';
import { DatabaseService } from '@app/database';
import { ErrorCode } from '../../common/api-error.js';
import { Owner } from '../../common/owner.decorator.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from './auth-user.js';
import { UsersRepository } from './users.repository.js';

/** How long an impersonation lasts. It cannot be renewed: the owner starts a new one. */
export const IMPERSONATION_SECONDS = 30 * 60;

export const impersonateSchema = z.object({
  /** A specific staff member or reseller of the provider; without it, the provider's main administrator. */
  userId: z.uuid().optional(),
  /** Shown to the provider in their activity log. */
  reason: z.string().trim().min(5).max(300),
  /** Off by default: the session can look, not change. */
  allowChanges: z.boolean().default(false),
});
export type Impersonate = z.infer<typeof impersonateSchema>;
const idSchema = z.uuid();

/** What stays closed even when changes are allowed: taking over an account, or changing who may do what. */
const NEVER = /^\/(auth\/change-password|users|staff-roles)(\/|$)/;
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

@Injectable()
export class ImpersonationService {
  constructor(
    private readonly db: DatabaseService,
    private readonly users: UsersRepository,
    private readonly tokens: TokenService,
    private readonly audit: AuditService,
  ) {}

  async start(owner: AuthUser, tenantId: string, input: Impersonate) {
    if (owner.impersonatedBy) throw new ForbiddenException('Already working as someone else');
    if (!owner.tenantIds?.includes(tenantId)) throw new NotFoundException('Provider not found');
    const target = input.userId
      ? await this.db.user.findFirst({ where: { id: input.userId, tenantId, isActive: true, role: { not: 'SUPER_ADMIN' } } })
      : await this.db.user.findFirst({ where: { tenantId, isActive: true, role: 'TENANT_ADMIN', staffRoleId: null }, orderBy: { createdAt: 'asc' } });
    if (!target) throw new NotFoundException(input.userId ? 'That user is not an active user of this provider' : 'This provider has no active administrator to work as');
    const as = await this.users.findActiveById(target.id);
    if (!as) throw new NotFoundException('That user cannot sign in (the provider or the account is suspended)');
    const readOnly = !input.allowChanges;
    const until = Math.floor(Date.now() / 1000) + IMPERSONATION_SECONDS;
    const token = await this.tokens.issue(as.id, { method: 'impersonation', claims: { imp: owner.id, imp_exp: until, ro: readOnly } });
    await this.audit.record({ tenantId, actor: owner.id, action: 'impersonation.start', entity: 'User', entityId: as.id, meta: { reason: input.reason, readOnly, email: as.email, until: new Date(until * 1000).toISOString() } });
    return {
      accessToken: token.accessToken,
      tokenType: 'Bearer' as const,
      expiresIn: IMPERSONATION_SECONDS,
      expiresAt: new Date(until * 1000).toISOString(),
      readOnly,
      user: { ...as, impersonatedBy: owner.id, readOnly },
    };
  }
}

@Controller('tenants')
export class ImpersonationController {
  constructor(private readonly impersonation: ImpersonationService) {}

  /**
   * The platform owner works as a provider's administrator (or one of its staff) for 30 minutes. **Read-only unless `allowChanges`**:
   * then every write is refused with 403 `IMPERSONATION_READ_ONLY`. Even with changes allowed, passwords, users and staff roles stay closed
   * (403 `IMPERSONATION_BLOCKED`). The start, the reason and every change made are in the provider's activity log. Sign out ends it.
   */
  @Owner()
  @Post(':id/impersonate')
  @HttpCode(200)
  start(@CurrentUser() owner: AuthUser, @Param('id', { schema: idSchema }) id: string, @Body({ schema: impersonateSchema }) body: Impersonate) {
    return this.impersonation.start(owner, id, body);
  }
}

/** Enforces the limits of an impersonation session and records what it changes. Everyone else passes straight through. */
@Injectable()
export class ImpersonationInterceptor implements NestInterceptor {
  constructor(private readonly audit: AuditService) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    const user = req.user;
    if (!user?.impersonatedBy || SAFE.has(req.method)) return next.handle();
    const path = req.path;
    if (path === '/auth/logout') {
      return next.handle().pipe(tap(() => void this.record(user, req, 'impersonation.end')));
    }
    if (user.readOnly) throw new ForbiddenException({ statusCode: 403, error: 'Forbidden', message: 'This session was opened read-only: nothing can be changed', code: ErrorCode.IMPERSONATION_READ_ONLY });
    if (NEVER.test(path)) throw new ForbiddenException({ statusCode: 403, error: 'Forbidden', message: 'This cannot be done while working as someone else', code: ErrorCode.IMPERSONATION_BLOCKED });
    return next.handle().pipe(tap(() => void this.record(user, req, 'impersonation.action')));
  }

  private record(user: AuthUser, req: Request, action: string) {
    return this.audit.record({ tenantId: user.tenantId, actor: user.impersonatedBy!, action, entity: 'User', entityId: user.id, meta: { method: req.method, path: req.path } }).catch(() => undefined);
  }
}
