import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { AuthUser } from '../../modules/auth/auth-user.js';

/**
 * The tenant a request acts on. A tenant admin or reseller always acts on their
 * own tenant: a different one in the request is refused, never silently
 * replaced. A super admin has no tenant of their own and must name one of the providers they may act on.
 */
export function tenantScope(user: AuthUser, requested?: string | null): string {
  if (user.role === 'SUPER_ADMIN') {
    if (!requested) throw new BadRequestException('tenantId is required for a super admin');
    if (!user.tenantIds?.includes(requested)) throw new ForbiddenException('Not your tenant');
    return requested;
  }
  if (!user.tenantId) throw new ForbiddenException('This account has no tenant');
  if (requested && requested !== user.tenantId) throw new ForbiddenException('Not your tenant');
  return user.tenantId;
}

/**
 * The reseller a request is restricted to, or null for no restriction. A reseller
 * sees only their own records; admins see the whole tenant.
 */
export function resellerScope(user: AuthUser): string | null {
  if (user.role !== 'RESELLER') return null;
  if (!user.resellerId) throw new ForbiddenException('This reseller account is not linked to a reseller');
  return user.resellerId;
}

/**
 * The rows a user may reach, as a `where` fragment. A tenant admin or reseller: their own tenant. A super admin who
 * names a tenant: that one, if it is theirs. A super admin who names none: all the providers they may act on, never
 * every provider there is.
 */
export function tenantWhere(user: AuthUser, requested?: string | null): { tenantId: string | { in: string[] } } {
  if (user.role === 'SUPER_ADMIN' && !requested) return { tenantId: { in: user.tenantIds ?? [] } };
  return { tenantId: tenantScope(user, requested) };
}
