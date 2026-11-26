import { Policy } from '@nestjs/authorization';
import type { AuthUser } from '../modules/auth/auth-user.js';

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

  /** Runs one tenant: plans, NAS devices, resellers, reports, payment review. */
  tenantAdmin(user: AuthUser | null): boolean {
    return user?.role === 'SUPER_ADMIN' || user?.role === 'TENANT_ADMIN';
  }

  /** Sells vouchers: a reseller from their wallet, or an admin directly. */
  seller(user: AuthUser | null): boolean {
    return !!user;
  }
}
