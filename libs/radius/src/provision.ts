import type { Prisma } from '@app/database';
import { ATTR, type RadiusRow } from './attributes.js';
import { formatExpiration, fupRate, planGroupRows, type PlanSpec } from './plan-rows.js';
import { fupGroupName } from './speed-windows.js';

/** A database or a transaction: everything here takes either, so callers decide the transaction boundary. */
export type Tx = Prisma.TransactionClient;

/**
 * Writes a plan's group rows, replacing the old ones. Safe to repeat. Callers
 * pass the plan's radiusGroup; changing a plan changes everyone in the group at once.
 */
export async function syncPlanGroup(tx: Tx, radiusGroup: string, plan: PlanSpec, now: Date = new Date()): Promise<void> {
  await writeGroup(tx, radiusGroup, planGroupRows(plan, now));
  await syncFupGroup(tx, radiusGroup, plan);
}

async function writeGroup(tx: Tx, radiusGroup: string, { check, reply }: { check: RadiusRow[]; reply: RadiusRow[] }): Promise<void> {
  await tx.radgroupcheck.deleteMany({ where: { groupname: radiusGroup } });
  await tx.radgroupreply.deleteMany({ where: { groupname: radiusGroup } });
  await tx.radgroupcheck.createMany({ data: check.map((r) => ({ groupname: radiusGroup, ...r })) });
  await tx.radgroupreply.createMany({ data: reply.map((r) => ({ groupname: radiusGroup, ...r })) });
}

/**
 * The group a plan's slowed-down subscribers are in: the plan's limits with the fair-use speed (no burst). Written when the plan has a
 * fair-use rule and removed when it does not; moving people out of it first is the caller's job (see applySpeedPolicies).
 */
export async function syncFupGroup(tx: Tx, radiusGroup: string, plan: PlanSpec): Promise<void> {
  const rate = fupRate(plan);
  if (!rate) {
    await removePlanGroup(tx, fupGroupName(radiusGroup));
    return;
  }
  await writeGroup(tx, fupGroupName(radiusGroup), planGroupRows(plan, new Date(), rate));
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

/**
 * Makes a subscriber loginable: a password that is theirs (a voucher's is its own code), the plan group, a usage
 * counter, and optionally a fixed address and device. Safe to repeat: the password and address are replaced.
 */
export async function provisionSubscriber(tx: Tx, o: { username: string; password: string; radiusGroup: string; staticIp?: string | null; mac?: string | null }): Promise<void> {
  await setCheck(tx, [o.username], { attribute: ATTR.password, op: ':=', value: o.password });
  await setSubscriberGroup(tx, o.username, o.radiusGroup);
  await setStaticIp(tx, o.username, o.staticIp ?? null);
  await setMac(tx, o.username, o.mac ?? null);
  await tx.voucherUsage.createMany({ data: [{ username: o.username }], skipDuplicates: true });
}

export async function setSubscriberPassword(tx: Tx, username: string, password: string): Promise<void> {
  await setCheck(tx, [username], { attribute: ATTR.password, op: ':=', value: password });
}

/** Moves a subscriber to another plan's group. */
export async function setSubscriberGroup(tx: Tx, username: string, radiusGroup: string): Promise<void> {
  await tx.radusergroup.deleteMany({ where: { username } });
  await tx.radusergroup.create({ data: { username, groupname: radiusGroup, priority: 1 } });
}

/** A fixed address for the session (Framed-IP-Address), or none. */
export async function setStaticIp(tx: Tx, username: string, ip: string | null): Promise<void> {
  await tx.radreply.deleteMany({ where: { username, attribute: 'Framed-IP-Address' } });
  if (ip) await tx.radreply.create({ data: { username, attribute: 'Framed-IP-Address', op: ':=', value: ip } });
}

/** Locks a login to one device, or lifts the lock. */
export async function setMac(tx: Tx, username: string, mac: string | null): Promise<void> {
  if (mac) return bindMac(tx, username, mac);
  await tx.radcheck.deleteMany({ where: { username, attribute: 'Calling-Station-Id' } });
}

/** Starts a new period: what was consumed so far no longer counts against the plan's time and data caps. */
export async function resetUsage(tx: Tx, username: string): Promise<{ closedSeconds: number; closedOctets: bigint }> {
  const before = await tx.voucherUsage.findUnique({ where: { username } });
  await tx.voucherUsage.upsert({ where: { username }, create: { username }, update: { closedOctets: 0, closedSeconds: 0 } });
  return { closedSeconds: before?.closedSeconds ?? 0, closedOctets: before?.closedOctets ?? 0n };
}
