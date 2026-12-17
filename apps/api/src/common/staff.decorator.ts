import { Can } from '@nestjs/authorization';
import { AccessPolicy } from './access.policy.js';
import type { Permission } from './permissions.js';

/** The route needs this permission: an administrator without a staff role has all of them, one with a role only those it lists. */
export const Staff = (permission: Permission) => Can(AccessPolicy, 'staff', () => [permission]);
