/**
 * What a staff role may grant. Each is a kind of administrator work; a route names the one it needs with `@Staff('…')`.
 * Managing users and roles is deliberately not here: only an administrator without a role can hand out access.
 */
export const PERMISSIONS = {
  'subscribers.adjust': 'Record debt, usage and quota by hand, set an end date, change a customer\'s plan or reseller, and bulk actions',
  'subscribers.suspend': 'Disable and enable subscribers',
  'subscribers.delete': 'Delete subscribers and use the trash (restore, empty)',
  'subscribers.refund': 'Take back a renewal, activation or add-on',
  'subscribers.import': 'Import subscribers from a file',
  'subscribers.setup': 'Subscriber policies, groups, add-on packages and the customer app\'s settings',
  'messaging.manage': 'The customer reminders: gateway, switches, texts, and the send log',
  'plans.manage': 'Create and edit plans',
  'devices.manage': 'Add, edit and remove routers and router groups',
  'resellers.manage': 'Create and edit resellers',
  'wallet.adjust': 'Adjust a reseller\'s wallet by hand',
  'sales.refund': 'Refund a voucher sale',
  'vouchers.manage': 'Create voucher batches and disable or enable vouchers',
  'cards.manage': 'Card print designs',
  'payments.review': 'Review payment receipts and bank statements',
  'payments.settings': 'Payment settings and the online payment provider',
  'sessions.disconnect': 'Disconnect customers and see the disconnect commands',
  'reports.view': 'The administrator\'s summary report and the financial report',
  'expenses.manage': 'Record, edit and delete the provider\'s expenses',
  'audit.view': 'The activity log: who changed what',
  'hotspot.manage': 'Hotspot login-page announcements',
  'support.manage': 'Answer customers\' support tickets and keep the FAQ',
} as const;

export type Permission = keyof typeof PERMISSIONS;
export const PERMISSION_LIST = Object.keys(PERMISSIONS) as Permission[];

/** Whether this user may do a kind of administrator work. For the checks that sit inside a route every signed-in user can reach. */
export function mayDo(user: { role: string; permissions: string[] | null }, permission: Permission): boolean {
  if (user.role === 'SUPER_ADMIN') return true;
  return user.role === 'TENANT_ADMIN' && (user.permissions === null || user.permissions.includes(permission));
}
