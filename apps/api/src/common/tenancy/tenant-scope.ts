import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { AuthUser } from '../../modules/auth/auth-user.js';

/**
 * The tenant a request acts on. A tenant admin or reseller always acts on their
 * own tenant: a different one in the request is refused, never silently
 * replaced. A super admin has no tenant of their own and must name one.
 */
export function tenantScope(user: AuthUser, requested?: string | null): string {
  if (user.role === 'SUPER_ADMIN') {
    if (!requested) throw new BadRequestException('tenantId is required for a super admin');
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
