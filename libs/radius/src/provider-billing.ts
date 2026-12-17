import type { PrismaClient } from '@app/database';

const DAY = 86_400_000;
/** How long before a period ends the next invoice is issued. */
export const INVOICE_LEAD_DAYS = 7;
/** The first invoice, issued at sign-up, is due after this many days: a trial. */
export const TRIAL_DAYS = 7;

/** The same day next month (UTC); the 31st becomes the last day of a shorter month. */
export function addMonth(d: Date): Date {
  const r = new Date(d);
  const day = r.getUTCDate();
  r.setUTCDate(1);
  r.setUTCMonth(r.getUTCMonth() + 1);
  const last = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0)).getUTCDate();
  r.setUTCDate(Math.min(day, last));
  return r;
}

/** The first invoice of a provider: this month, due after the trial. */
export function firstInvoice(tenantId: string, tier: string, amount: number | string, now = new Date()) {
  return { tenantId, tier, amount, periodStart: now, periodEnd: addMonth(now), dueAt: new Date(now.getTime() + TRIAL_DAYS * DAY) };
}

export interface ProviderBillingReport { issued: number; suspended: number }

/**
 * Issues next month's invoice a week before the paid month ends, and suspends a provider whose invoice is still open
 * past its due date plus the grace days. Safe to run often: an invoice is unique per provider and period.
 */
export async function runProviderBilling(db: PrismaClient, now = new Date()): Promise<ProviderBillingReport> {
  const report: ProviderBillingReport = { issued: 0, suspended: 0 };
  const billings = await db.providerBilling.findMany();
  for (const b of billings) {
    if (!b.autoInvoice) continue;
    const latest = await db.providerInvoice.findFirst({ where: { tenantId: b.tenantId }, orderBy: { periodStart: 'desc' } });
    if (!latest || latest.status === 'OPEN') continue;
    if (latest.periodEnd.getTime() - now.getTime() > INVOICE_LEAD_DAYS * DAY) continue;
    const created = await db.providerInvoice.createMany({
      data: [{ tenantId: b.tenantId, tier: b.tier, amount: b.price, periodStart: latest.periodEnd, periodEnd: addMonth(latest.periodEnd), dueAt: latest.periodEnd }],
      skipDuplicates: true,
    });
    report.issued += created.count;
  }
  const open = await db.providerInvoice.findMany({ where: { status: 'OPEN', dueAt: { lt: now } }, select: { tenantId: true, dueAt: true } });
  const grace = new Map(billings.map((b) => [b.tenantId, b.graceDays]));
  for (const inv of open) {
    const g = grace.get(inv.tenantId);
    if (g === undefined || inv.dueAt.getTime() + g * DAY >= now.getTime()) continue;
    const r = await db.tenant.updateMany({ where: { id: inv.tenantId, status: 'ACTIVE' }, data: { status: 'SUSPENDED' } });
    if (r.count > 0) {
      await db.providerBilling.update({ where: { tenantId: inv.tenantId }, data: { suspendedForDebt: true } });
      report.suspended += 1;
    }
  }
  return report;
}

/** After a payment or a voided invoice: lifts a suspension this billing caused once nothing is overdue past its grace. */
export async function liftSuspensionIfSettled(db: Pick<PrismaClient, 'providerBilling' | 'providerInvoice' | 'tenant'>, tenantId: string, now = new Date()): Promise<boolean> {
  const b = await db.providerBilling.findUnique({ where: { tenantId } });
  if (!b?.suspendedForDebt) return false;
  const stillOwing = await db.providerInvoice.count({ where: { tenantId, status: 'OPEN', dueAt: { lt: new Date(now.getTime() - b.graceDays * DAY) } } });
  if (stillOwing > 0) return false;
  await db.tenant.updateMany({ where: { id: tenantId, status: 'SUSPENDED' }, data: { status: 'ACTIVE' } });
  await db.providerBilling.update({ where: { tenantId }, data: { suspendedForDebt: false } });
  return true;
}
