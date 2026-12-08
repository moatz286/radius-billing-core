import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Stable, machine-readable reasons. A client switches on `code`, never on the English `message`, which may be
 * reworded or translated. Adding a code is safe; renaming or removing one is a breaking change.
 */
export const ErrorCode = {
  WALLET_INSUFFICIENT: 'WALLET_INSUFFICIENT',
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  SALE_ALREADY_REFUNDED: 'SALE_ALREADY_REFUNDED',
  REFUND_VOUCHERS_IN_USE: 'REFUND_VOUCHERS_IN_USE',
  CHARGE_ALREADY_REFUNDED: 'CHARGE_ALREADY_REFUNDED',
  STAFF_ROLE_IN_USE: 'STAFF_ROLE_IN_USE',
  CHARGE_NOT_REFUNDABLE: 'CHARGE_NOT_REFUNDABLE',
  REFUND_NOT_LATEST: 'REFUND_NOT_LATEST',
  RECEIPT_ALREADY_PENDING: 'RECEIPT_ALREADY_PENDING',
  RECEIPT_TOO_MANY: 'RECEIPT_TOO_MANY',
  RECEIPT_DUPLICATE_TRX: 'RECEIPT_DUPLICATE_TRX',
  PAYMENT_ALREADY_COMPLETE: 'PAYMENT_ALREADY_COMPLETE',
  PAYMENT_EXPIRED: 'PAYMENT_EXPIRED',
  PAYMENT_NOT_OPEN: 'PAYMENT_NOT_OPEN',
  SESSION_ALREADY_QUEUED: 'SESSION_ALREADY_QUEUED',
  SHIFT_ALREADY_OPEN: 'SHIFT_ALREADY_OPEN',
  NO_OPEN_SHIFT: 'NO_OPEN_SHIFT',
  SHIFT_CLOSED: 'SHIFT_CLOSED',
  TENDER_TOO_LOW: 'TENDER_TOO_LOW',
  DEVICE_HAS_OPEN_SESSIONS: 'DEVICE_HAS_OPEN_SESSIONS',
  SUBSCRIBER_USERNAME_TAKEN: 'SUBSCRIBER_USERNAME_TAKEN',
  SUBSCRIBER_DISABLED: 'SUBSCRIBER_DISABLED',
  SUBSCRIBER_ONLINE: 'SUBSCRIBER_ONLINE',
  SUBSCRIBER_NOT_ACTIVE: 'SUBSCRIBER_NOT_ACTIVE',
  SUBSCRIBER_BALANCE_INSUFFICIENT: 'SUBSCRIBER_BALANCE_INSUFFICIENT',
  APP_NOT_ENABLED: 'APP_NOT_ENABLED',
  APP_PERMISSION_DENIED: 'APP_PERMISSION_DENIED',
  APP_ACCOUNT_LOCKED: 'APP_ACCOUNT_LOCKED',
  LIMIT_REACHED: 'LIMIT_REACHED',
  EMAIL_TAKEN: 'EMAIL_TAKEN',
  PROVIDER_PAYMENT_PENDING: 'PROVIDER_PAYMENT_PENDING',
  PROVIDER_PAYMENT_REFERENCE_USED: 'PROVIDER_PAYMENT_REFERENCE_USED',
  PROVIDER_PAYMENT_NOT_PENDING: 'PROVIDER_PAYMENT_NOT_PENDING',
  TENANT_SLUG_TAKEN: 'TENANT_SLUG_TAKEN',
  TENANT_SLUG_RESERVED: 'TENANT_SLUG_RESERVED',
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** An HTTP error with a `code` next to the `message`, in the same shape Nest's own exceptions use. */
export class CodedHttpException extends HttpException {
  constructor(status: HttpStatus, code: ErrorCode, message: string, extra: Record<string, unknown> = {}) {
    super({ statusCode: status, error: HttpStatus[status]?.replace(/_/g, ' ') ?? 'Error', message, code, ...extra }, status);
  }
}

export const conflict = (code: ErrorCode, message: string, extra?: Record<string, unknown>) => new CodedHttpException(HttpStatus.CONFLICT, code, message, extra);
