import { ATTR, type RadiusRow } from './attributes.js';

/** The plan fields that reach FreeRADIUS. */
export interface PlanSpec {
  simultaneousUse: number;
  uptimeSeconds: number | null;
  /** Total data cap in MiB. */
  dataMiB: bigint | number | null;
  downKbps: number;
  upKbps: number;
  idleTimeout: number | null;
  interimInterval: number;
}

export interface GroupRows {
  /** radgroupcheck: what the user is checked against. */
  check: RadiusRow[];
  /** radgroupreply: what the NAS is told. */
  reply: RadiusRow[];
}

const MIB = 1024n * 1024n;

/**
 * The FreeRADIUS group rows for a plan.
 *
 * Mikrotik-Rate-Limit is "rx/tx" from the router's side: rx is what the router
 * receives from the client (the client's upload), so the string is up/down.
 * Time and data caps are check items that sqlcounters compare with
 * voucher_usage; validity (wall-clock life) is not here: it starts at first
 * login, so the expiry job writes an Expiration row per voucher.
 */
export function planGroupRows(plan: PlanSpec): GroupRows {
  const check: RadiusRow[] = [{ attribute: ATTR.simultaneousUse, op: ':=', value: String(plan.simultaneousUse) }];
  if (plan.uptimeSeconds != null) {
    check.push({ attribute: ATTR.maxSession, op: ':=', value: String(plan.uptimeSeconds) });
  }
  if (plan.dataMiB != null) {
    check.push({ attribute: ATTR.maxOctets, op: ':=', value: String(BigInt(plan.dataMiB) * MIB) });
  }

  const reply: RadiusRow[] = [
    { attribute: ATTR.rateLimit, op: ':=', value: `${plan.upKbps}k/${plan.downKbps}k` },
    { attribute: ATTR.interimInterval, op: ':=', value: String(plan.interimInterval) },
  ];
  if (plan.idleTimeout != null) {
    reply.push({ attribute: ATTR.idleTimeout, op: ':=', value: String(plan.idleTimeout) });
  }
  return { check, reply };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * An instant as rlm_expiration reads it: "Jan 02 2027 15:04:05". The server
 * reads it in its own time zone, so the FreeRADIUS container must run in UTC.
 */
export function formatExpiration(at: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${MONTHS[at.getUTCMonth()]} ${p(at.getUTCDate())} ${at.getUTCFullYear()} ${p(at.getUTCHours())}:${p(at.getUTCMinutes())}:${p(at.getUTCSeconds())}`;
}
