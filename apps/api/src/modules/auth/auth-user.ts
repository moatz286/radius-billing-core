import type { Role } from '@app/database';

/** The signed-in user as every request sees it. Never carries the password hash. */
export interface AuthUser {
  id: string;
  /** null for SUPER_ADMIN, who works across tenants. */
  tenantId: string | null;
  /** Set when role is RESELLER. */
  resellerId: string | null;
  role: Role;
  email: string;
  locale: string;
  /** For an administrator: null means everything; a list means a staff role, and only what it names. Always null for the rest. */
  permissions: string[] | null;
  /** For a super admin: the providers they may act on (the ones they created and those that signed up alone). Not set for the rest. */
  tenantIds?: string[];
  /** Set when the platform owner is working as this user: the owner's id. */
  impersonatedBy?: string;
  /** While impersonating: nothing may be changed. */
  readOnly?: boolean;
}

declare module '@nestjs/authentication' {
  interface AuthenticationTypes {
    user: AuthUser;
    // Bearer tokens only: refresh tokens would need a shared store, and the user
    // is reloaded on every request, so a long-lived access token is not a risk.
    refreshTokens: false;
  }
}
