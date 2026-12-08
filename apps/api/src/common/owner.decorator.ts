import { Can } from '@nestjs/authorization';
import { AccessPolicy } from './access.policy.js';

/**
 * Only the platform owner (a super admin) may call this route. A provider's own administrator may not, even though
 * it acts on their provider: payment details, groups, the customer app, reminders and staff are set by the owner.
 * Reading stays open to the administrator where screens need it.
 */
export const Owner = () => Can(AccessPolicy, 'superAdmin');
