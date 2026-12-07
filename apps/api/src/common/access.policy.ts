import { Policy } from '@nestjs/authorization';
import type { AuthUser } from '../modules/auth/auth-user.js';
import { mayDo, type Permission } from './permissions.js';

/**
 * Who may do what, by role. Routes name an ability with @Can(AccessPolicy, 'ability');
 * a route that names none is denied. Record-level rules (a reseller sees only
 * their own vouchers) live in the services, which scope every query by tenant
 * and reseller.
 */
@Policy()
export class AccessPolicy {
  /** The platform operator. */
  superAdmin(user: AuthUser | null): boolean {
    return user?.role === 'SUPER_ADMIN';
  }

  /** Runs one tenant, with nothing held back: managing users and roles, and everything a staff role can be given. A staff member with a role is not this. */
  tenantAdmin(user: AuthUser | null): boolean {
    return user?.role === 'SUPER_ADMIN' || (user?.role === 'TENANT_ADMIN' && user.permissions === null);
  }

  /** One kind of administrator work: an administrator without a role may, one with a role only if it lists the permission. */
  staff(user: AuthUser | null, permission: Permission): boolean {
    return !!user && mayDo(user, permission);
  }

  /** Sells vouchers: a reseller from their wallet, or an admin directly. */
  seller(user: AuthUser | null): boolean {
    return !!user;
  }
}
