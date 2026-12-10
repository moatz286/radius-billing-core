import type { SecretBox } from '@app/crypto';
import { Prisma, type MessageKind, type PrismaClient } from '@app/database';
import { normalisePhone } from './phone.js';
import { createProvider, describeError, type Fetch } from './providers.js';
import { providerReady, readReminders, type ReminderSettings, type TemplateKind } from './settings.js';
import { khartoumDay, renderTemplate, templateFor, type TemplateValues } from './templates.js';

const DAY = 86_400_000;
export const MAX_ATTEMPTS = 3;
/** Minutes to wait after the first and second failure. */
const BACKOFF_MIN = [5, 30];
/** A message claimed this long ago and never finished belongs to a worker that died: it is tried again. */
const CLAIM_TIMEOUT_MS = 5 * 60_000;
/** How far back "just expired" and "just suspended" reach, so switching reminders on does not text everyone from last year. */
const LOOKBACK_DAYS = 2;

export interface QueueReport {
  /** New log rows: messages waiting to go out, and the ones recorded as unsendable (a bad number). */
  queued: number;
}

const KIND_OF: Record<TemplateKind, MessageKind> = { expirySoon: 'EXPIRY_SOON', expired: 'EXPIRED', debtSuspended: 'DEBT_SUSPENDED' };

interface Candidate {
  id: string;
  username: string;
  fullName: string;
  phone: string | null;
  planId: string;
  expiresAt: Date | null;
  balance: Prisma.Decimal;
  debtSince: Date | null;
}
const pick = { id: true, username: true, fullName: true, phone: true, planId: true, expiresAt: true, balance: true, debtSince: true } as const;

async function candidates(db: PrismaClient, tenantId: string, kind: TemplateKind, s: ReminderSettings, now: Date): Promise<Candidate[]> {
  const base = { tenantId, trashedAt: null };
  if (kind === 'expirySoon') {
    // Customers on automatic renewal are renewed by the job-worker, not warned.
    return db.subscriber.findMany({
      where: { ...base, status: 'ACTIVE', autoRenew: false, expiresAt: { gt: now, lte: new Date(now.getTime() + s.triggers.expirySoon.daysBefore * DAY) } },
      select: pick,
      orderBy: { expiresAt: 'asc' },
      take: 500,
    });
  }
  if (kind === 'expired') {
    return db.subscriber.findMany({ where: { ...base, status: 'EXPIRED', expiresAt: { gte: new Date(now.getTime() - LOOKBACK_DAYS * DAY), lte: now } }, select: pick, orderBy: { expiresAt: 'desc' }, take: 500 });
  }
  return db.subscriber.findMany({
    where: { ...base, status: 'DISABLED', disabledReason: 'DEBT', updatedAt: { gte: new Date(now.getTime() - LOOKBACK_DAYS * DAY) } },
    select: pick,
    orderBy: { updatedAt: 'desc' },
    take: 500,
  });
}

/** Queues the reminders each provider has switched on. Safe to run every minute: a reminder is queued once per period. */
export async function queueReminders(db: PrismaClient, o: { now?: Date } = {}): Promise<QueueReport> {
  const now = o.now ?? new Date();
  const report: QueueReport = { queued: 0 };
  const tenants = await db.tenant.findMany({ where: { status: 'ACTIVE', settings: { path: ['reminders', 'enabled'], equals: true } }, select: { id: true, settings: true } });
  for (const tenant of tenants) {
    const s = readReminders(tenant.settings);
    if (!s.enabled || !providerReady(s)) continue;
    for (const kind of Object.keys(KIND_OF) as TemplateKind[]) {
      if (!s.triggers[kind].enabled) continue;
      const subs = await candidates(db, tenant.id, kind, s, now);
      if (subs.length === 0) continue;
      const plans = new Map((await db.plan.findMany({ where: { id: { in: [...new Set(subs.map((c) => c.planId))] } }, select: { id: true, name: true } })).map((p) => [p.id, p.name]));
      const template = templateFor(s, kind);
      const rows: Prisma.MessageLogCreateManyInput[] = [];
      for (const c of subs) {
        if (!c.phone) continue; // nothing to send to, and not worth a row per customer
        const period = kind === 'debtSuspended' ? (c.debtSince?.getTime() ?? 0) : (c.expiresAt?.getTime() ?? 0);
        const to = normalisePhone(c.phone, s.countryCode);
        const values: TemplateValues = {
          name: c.fullName,
          username: c.username,
          plan: plans.get(c.planId) ?? '',
          expiry: c.expiresAt ? khartoumDay(c.expiresAt) : '',
          days: c.expiresAt ? Math.max(0, Math.ceil((c.expiresAt.getTime() - now.getTime()) / DAY)) : 0,
          balance: c.balance.abs().toFixed(2),
        };
        rows.push({
          tenantId: tenant.id,
          subscriberId: c.id,
          username: c.username,
          phone: to ?? c.phone,
          kind: KIND_OF[kind],
          status: to ? 'PENDING' : 'SKIPPED',
          error: to ? null : 'The phone number is not a valid number',
          body: renderTemplate(template, values),
          provider: s.provider,
          dedupeKey: `${kind}:${c.id}:${period}`,
        });
      }
      if (rows.length === 0) continue;
      const { count } = await db.messageLog.createMany({ data: rows, skipDuplicates: true });
      report.queued += count;
    }
  }
  return report;
}

export interface SendReport {
  sent: number;
  failed: number;
  retrying: number;
  skipped: number;
}

export interface SendOptions {
  box: SecretBox | null;
  now?: Date;
  limit?: number;
  concurrency?: number;
  /** Stop starting new messages after this long, so a slow gateway does not hold up the job-worker. */
  budgetMs?: number;
  fetchImpl?: Fetch;
}

interface Claimed {
  id: string;
  tenantId: string;
  phone: string | null;
  body: string;
  kind: MessageKind;
  attempts: number;
}

async function claim(db: PrismaClient, now: Date, limit: number, only?: string): Promise<Claimed[]> {
  const stale = new Date(now.getTime() - CLAIM_TIMEOUT_MS);
  return db.$queryRaw<Claimed[]>(Prisma.sql`
    UPDATE "MessageLog" SET status = 'SENDING', "claimedAt" = ${now}, attempts = attempts + 1
    WHERE id IN (
      SELECT id FROM "MessageLog"
      WHERE attempts < ${MAX_ATTEMPTS}
        ${only ? Prisma.sql`AND id = ${only}::uuid` : Prisma.empty}
        AND ((status = 'PENDING' AND "nextAttemptAt" <= ${now}) OR (status = 'SENDING' AND "claimedAt" < ${stale}))
      ORDER BY "nextAttemptAt", "createdAt"
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED)
    RETURNING id, "tenantId", phone, body, kind, attempts`);
}

/** Sends what is waiting. A failure is tried again twice more, 5 and 30 minutes later, then kept as FAILED. */
export async function sendPendingMessages(db: PrismaClient, o: SendOptions): Promise<SendReport> {
  const now = o.now ?? new Date();
  const report: SendReport = { sent: 0, failed: 0, retrying: 0, skipped: 0 };
  // A worker that died mid-send leaves SENDING rows past their attempts: close them out.
  await db.messageLog.updateMany({
    where: { status: 'SENDING', attempts: { gte: MAX_ATTEMPTS }, claimedAt: { lt: new Date(now.getTime() - CLAIM_TIMEOUT_MS) } },
    data: { status: 'FAILED', error: 'The worker stopped before the gateway answered' },
  });
  const deadline = Date.now() + (o.budgetMs ?? 30_000);
  const settings = new Map<string, ReminderSettings>();
  const settingsOf = async (tenantId: string) => {
    if (!settings.has(tenantId)) settings.set(tenantId, readReminders((await db.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } }))?.settings));
    return settings.get(tenantId)!;
  };
  const batch = await claim(db, now, o.limit ?? 100);
  const queue = [...batch];
  const worker = async () => {
    for (let m = queue.shift(); m; m = queue.shift()) {
      if (Date.now() > deadline) {
        // Out of time: give it back untouched for the next run.
        await db.messageLog.update({ where: { id: m.id }, data: { status: 'PENDING', claimedAt: null, attempts: { decrement: 1 } } });
        continue;
      }
      await sendOne(db, m, await settingsOf(m.tenantId), o, report);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, o.concurrency ?? 5) }, worker));
  return report;
}

async function sendOne(db: PrismaClient, m: Claimed, s: ReminderSettings, o: SendOptions, report: SendReport): Promise<void> {
  const now = o.now ?? new Date();
  // TEST messages are sent at once by the API; queued reminders honour the master switch. A card was asked for by a person, so only the gateway has to be ready.
  const switchedOff = m.kind === 'CARD' ? false : !s.enabled;
  if (switchedOff || !providerReady(s) || !m.phone) {
    await db.messageLog.update({ where: { id: m.id }, data: { status: 'SKIPPED', error: !m.phone ? 'No phone number' : 'The gateway was switched off or removed before it was sent' } });
    report.skipped++;
    return;
  }
  try {
    const provider = createProvider(s, o.box, o.fetchImpl);
    const { ref } = await provider.send({ to: m.phone, text: m.body, reference: m.id, kind: m.kind });
    await db.messageLog.update({ where: { id: m.id }, data: { status: 'SENT', sentAt: new Date(), providerRef: ref ?? null, error: null, provider: provider.name } });
    report.sent++;
  } catch (e) {
    const error = describeError(e).slice(0, 300);
    if (m.attempts >= MAX_ATTEMPTS) {
      await db.messageLog.update({ where: { id: m.id }, data: { status: 'FAILED', error } });
      report.failed++;
    } else {
      const wait = BACKOFF_MIN[m.attempts - 1] ?? 30;
      await db.messageLog.update({ where: { id: m.id }, data: { status: 'PENDING', error, nextAttemptAt: new Date(now.getTime() + wait * 60_000) } });
      report.retrying++;
    }
  }
}

/** Sends one waiting message now instead of at the worker's next run. If it fails, the worker's retries still apply. */
export async function deliverNow(db: PrismaClient, id: string, o: SendOptions): Promise<SendReport> {
  const report: SendReport = { sent: 0, failed: 0, retrying: 0, skipped: 0 };
  const [m] = await claim(db, o.now ?? new Date(), 1, id);
  if (!m) return report;
  const tenant = await db.tenant.findUnique({ where: { id: m.tenantId }, select: { settings: true } });
  await sendOne(db, m, readReminders(tenant?.settings), o, report);
  return report;
}

/** Sends one test message now, outside the queue, and keeps it in the log. Returns the log row. */
export async function sendTestMessage(db: PrismaClient, o: { tenantId: string; phone: string; text: string; box: SecretBox | null; fetchImpl?: Fetch }) {
  const tenant = await db.tenant.findUniqueOrThrow({ where: { id: o.tenantId }, select: { settings: true } });
  const s = readReminders(tenant.settings);
  const to = normalisePhone(o.phone, s.countryCode);
  if (!to) return db.messageLog.create({ data: { tenantId: o.tenantId, phone: o.phone, kind: 'TEST', status: 'FAILED', body: o.text, error: 'The phone number is not a valid number', attempts: 1 } });
  const row = await db.messageLog.create({ data: { tenantId: o.tenantId, phone: to, kind: 'TEST', status: 'SENDING', body: o.text, provider: s.provider, attempts: 1, claimedAt: new Date() } });
  try {
    const { ref } = await createProvider(s, o.box, o.fetchImpl).send({ to, text: o.text, reference: row.id, kind: 'TEST' });
    return await db.messageLog.update({ where: { id: row.id }, data: { status: 'SENT', sentAt: new Date(), providerRef: ref ?? null } });
  } catch (e) {
    return await db.messageLog.update({ where: { id: row.id }, data: { status: 'FAILED', error: describeError(e).slice(0, 300) } });
  }
}
