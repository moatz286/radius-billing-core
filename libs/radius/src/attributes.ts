/**
 * FreeRADIUS attribute names, in one place so they can be checked against the
 * server's dictionary and sqlcounter configuration (see infra/freeradius).
 */
export const ATTR = {
  password: 'Cleartext-Password',
  /** Set to Reject to refuse a voucher (disabled, expired, depleted). */
  authType: 'Auth-Type',
  /** Wall-clock end of life, checked by rlm_expiration. */
  expiration: 'Expiration',
  simultaneousUse: 'Simultaneous-Use',
  /** Total online time cap in seconds; counted by an sqlcounter over voucher_usage.closed_seconds. */
  maxSession: 'Max-All-Session',
  /** Total data cap in octets; counted by an sqlcounter over voucher_usage.closed_octets. */
  maxOctets: 'Max-Total-Octets',
  rateLimit: 'Mikrotik-Rate-Limit',
  interimInterval: 'Acct-Interim-Interval',
  idleTimeout: 'Idle-Timeout',
} as const;

export type RadiusOp = ':=' | '=' | '==' | '+=';

export interface RadiusRow {
  attribute: string;
  op: RadiusOp;
  value: string;
}
