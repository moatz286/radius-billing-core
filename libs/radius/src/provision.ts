import type { Prisma } from '@app/database';
import { ATTR, type RadiusRow } from './attributes.js';
import { formatExpiration, planGroupRows, type PlanSpec } from './plan-rows.js';

/** A database or a transaction: everything here takes either, so callers decide the transaction boundary. */
export type Tx = Prisma.TransactionClient;

/**
 * Writes a plan's group rows, replacing the old ones. Safe to repeat. Callers
 * pass the plan's radiusGroup; changing a plan changes everyone in the group at once.
 */
export async function syncPlanGroup(tx: Tx, radiusGroup: string, plan: PlanSpec): Promise<void> {
  const { check, reply } = planGroupRows(plan);
  await tx.radgroupcheck.deleteMany({ where: { groupname: radiusGroup } });
  await tx.radgroupreply.deleteMany({ where: { groupname: radiusGroup } });
  await tx.radgroupcheck.createMany({ data: check.map((r) => ({ groupname: radiusGroup, ...r })) });
  await tx.radgroupreply.createMany({ data: reply.map((r) => ({ groupname: radiusGroup, ...r })) });
}

export async function removePlanGroup(tx: Tx, radiusGroup: string): Promise<void> {
  await tx.radgroupcheck.deleteMany({ where: { groupname: radiusGroup } });
  await tx.radgroupreply.deleteMany({ where: { groupname: radiusGroup } });
}

const dedupe = <T>(xs: T[]) => [...new Set(xs)];

/**
 * Makes vouchers loginable: password, plan group and a zeroed usage counter.
 * Safe to repeat (existing rows are kept). One statement per table, so a batch
 * of thousands is a handful of queries.
 */
export async function provisionVouchers(tx: Tx, usernames: string[], radiusGroup: string): Promise<void> {
  const names = dedupe(usernames);
  if (names.length === 0) return;
  await tx.radcheck.createMany({
    data: names.map((username) => ({ username, attribute: ATTR.password, op: ':=', value: username })),
    skipDuplicates: true,
  });
  await tx.radusergroup.createMany({
    data: names.map((username) => ({ username, groupname: radiusGroup, priority: 1 })),
    skipDuplicates: true,
  });
  await tx.voucherUsage.createMany({ data: names.map((username) => ({ username })), skipDuplicates: true });
}

/** Removes a voucher's login. Its usage row stays: it is the record of what was consumed. */
export async function deprovisionVouchers(tx: Tx, usernames: string[]): Promise<void> {
  if (usernames.length === 0) return;
  await tx.radcheck.deleteMany({ where: { username: { in: usernames } } });
  await tx.radreply.deleteMany({ where: { username: { in: usernames } } });
  await tx.radusergroup.deleteMany({ where: { username: { in: usernames } } });
}

async function setCheck(tx: Tx, usernames: string[], row: RadiusRow): Promise<void> {
  for (const username of usernames) {
    await tx.radcheck.upsert({
      where: { username_attribute: { username, attribute: row.attribute } },
      create: { username, ...row },
      update: { op: row.op, value: row.value },
    });
  }
}

/** Refuses logins for these vouchers (disabled, expired, depleted) until `unblockVouchers`. */
export function blockVouchers(tx: Tx, usernames: string[]): Promise<void> {
  return setCheck(tx, usernames, { attribute: ATTR.authType, op: ':=', value: 'Reject' });
}

export async function unblockVouchers(tx: Tx, usernames: string[]): Promise<void> {
  if (usernames.length === 0) return;
  await tx.radcheck.deleteMany({ where: { username: { in: usernames }, attribute: ATTR.authType } });
}

/** Sets the end of a voucher's life; FreeRADIUS rejects logins after it. */
export function setExpiration(tx: Tx, usernames: string[], at: Date): Promise<void> {
  return setCheck(tx, usernames, { attribute: ATTR.expiration, op: ':=', value: formatExpiration(at) });
}

/** Binds a voucher to one device (plans with macBind). */
export function bindMac(tx: Tx, username: string, mac: string) {
  return setCheck(tx, [username], { attribute: 'Calling-Station-Id', op: '==', value: normalizeMac(mac) });
}

/** Aa-bB-cC... or aabb.ccdd... to the MikroTik form AA:BB:CC:DD:EE:FF. */
export function normalizeMac(mac: string): string {
  const hex = mac.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (hex.length !== 12) throw new RangeError(`Not a MAC address: ${mac}`);
  return hex.match(/../g)!.join(':');
}
