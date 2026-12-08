import { Body, Controller, Injectable, Post } from '@nestjs/common';
import { CurrentUser } from '@nestjs/authentication';
import { z } from 'zod';
import { DatabaseService } from '@app/database';
import { blockVouchers, provisionSubscriber, setExpiration } from '@app/radius';
import { parseCsv } from '../../common/csv.js';
import { isUniqueViolation } from '../../common/db-errors.js';
import { khartoumDayEnd } from '../../common/khartoum.js';
import { Decimal } from '../../common/money.js';
import { tenantScope } from '../../common/tenancy/tenant-scope.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthUser } from '../auth/auth-user.js';
import { newSubscriberPassword } from './subscribers.service.js';
import { passwordSchema, usernameSchema } from './subscribers.schemas.js';
import { normalizeMac } from '@app/radius';
import { Staff } from '../../common/staff.decorator.js';
import { TenantLimitsService } from '../tenant-limits/tenant-limits.js';

export const IMPORT_MAX_ROWS = 2000;

export const importSchema = z.object({
  tenantId: z.uuid().optional(),
  /** The file's text: a header row, then one subscriber per line. */
  csv: z.string().min(1).max(900_000),
  /** Used for rows that name no plan. */
  planId: z.uuid().optional(),
  /** Hands every imported subscriber to this reseller; without it they are the provider's own. */
  resellerId: z.uuid().optional(),
  /** Create the groups the file names that do not exist yet. */
  createGroups: z.boolean().default(false),
  /** Check everything and write nothing. On unless you turn it off, so a first try is always safe. */
  dryRun: z.boolean().default(true),
});
export type ImportBody = z.infer<typeof importSchema>;

/** The columns the file may have, by the names it may use (case, spaces, dashes and underscores do not matter). */
const COLUMNS = {
  username: ['username', 'user', 'login', 'account'],
  password: ['password', 'pass', 'pwd'],
  fullName: ['fullname', 'name', 'customer', 'customername'],
  phone: ['phone', 'mobile', 'tel', 'telephone'],
  address: ['address', 'location'],
  notes: ['notes', 'note', 'comment', 'comments'],
  plan: ['plan', 'plancode', 'package'],
  service: ['service', 'type'],
  expires: ['expires', 'expiresat', 'expiry', 'expirydate', 'enddate', 'expiration'],
  balance: ['balance', 'credit'],
  group: ['group', 'area'],
  staticIp: ['staticip', 'ip', 'ipaddress'],
  mac: ['mac', 'macaddress'],
} as const;
type Column = keyof typeof COLUMNS;

const squash = (s: string) => s.toLowerCase().replace(/[\s_\-.]/g, '');

/** A day (2026-12-31 or 31/12/2026, valid through the end of that Khartoum day) or a full date and time. */
function parseExpiry(raw: string): Date | null {
  const v = raw.trim();
  const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v);
  const day = dmy ? `${dmy[3]}-${dmy[2]!.padStart(2, '0')}-${dmy[1]!.padStart(2, '0')}` : /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
  if (day) {
    if (Number.isNaN(Date.parse(`${day}T00:00:00Z`)) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) return null;
    return khartoumDayEnd(day);
  }
  if (!/^\d{4}-\d{2}-\d{2}T/.test(v)) return null;
  const at = new Date(v);
  return Number.isNaN(at.getTime()) ? null : at;
}

const optionalText = (max: number) => z.string().trim().max(max);

interface RowIssue {
  code: string;
  message: string;
}

@Injectable()
export class SubscriberImportService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly limits: TenantLimitsService,
  ) {}

  async import(user: AuthUser, input: ImportBody) {
    const tenantId = tenantScope(user, input.tenantId);
    let table: string[][];
    try {
      table = parseCsv(input.csv);
    } catch (e) {
      return { dryRun: input.dryRun, fileError: { code: 'CSV_UNREADABLE', message: (e as Error).message }, summary: null, rows: [] };
    }
    const [header, ...body] = table;
    if (!header) return { dryRun: input.dryRun, fileError: { code: 'CSV_EMPTY', message: 'The file has no rows' }, summary: null, rows: [] };
    if (body.length > IMPORT_MAX_ROWS) return { dryRun: input.dryRun, fileError: { code: 'CSV_TOO_MANY_ROWS', message: `At most ${IMPORT_MAX_ROWS} subscribers a time; this file has ${body.length}` }, summary: null, rows: [] };

    const at = new Map<Column, number>();
    const ignored: string[] = [];
    header.forEach((h, i) => {
      const column = (Object.keys(COLUMNS) as Column[]).find((c) => (COLUMNS[c] as readonly string[]).includes(squash(h)));
      if (column && !at.has(column)) at.set(column, i);
      else ignored.push(h.trim());
    });
    const missing = (['username', 'fullName'] as Column[]).filter((c) => !at.has(c));
    if (missing.length) return { dryRun: input.dryRun, fileError: { code: 'CSV_MISSING_COLUMNS', message: `The header needs: ${missing.join(', ')}` }, summary: null, rows: [], ignoredColumns: ignored };

    // What rows may point at: the provider's plans (by code), groups (by name) and the reseller, if one was named.
    const plans = new Map((await this.db.plan.findMany({ where: { tenantId, isActive: true } })).map((p) => [p.code.toLowerCase(), p]));
    const defaultPlan = input.planId ? (await this.db.plan.findFirst({ where: { id: input.planId, tenantId, isActive: true } })) : null;
    if (input.planId && !defaultPlan) return { dryRun: input.dryRun, fileError: { code: 'PLAN_NOT_FOUND', message: 'The default plan was not found' }, summary: null, rows: [] };
    if (input.resellerId && !(await this.db.reseller.findFirst({ where: { id: input.resellerId, tenantId, isActive: true } }))) {
      return { dryRun: input.dryRun, fileError: { code: 'RESELLER_NOT_FOUND', message: 'The reseller was not found' }, summary: null, rows: [] };
    }
    const groups = new Map((await this.db.subscriberGroup.findMany({ where: { tenantId } })).map((g) => [g.name.toLowerCase(), g.id]));

    const cell = (r: string[], c: Column) => (at.has(c) ? (r[at.get(c)!] ?? '').trim() : '');
    const names = body.map((r) => cell(r, 'username').toLowerCase()).filter(Boolean);
    const taken = new Set([
      ...(await this.db.subscriber.findMany({ where: { username: { in: names } }, select: { username: true } })).map((s) => s.username),
      ...(await this.db.voucher.findMany({ where: { username: { in: names } }, select: { username: true } })).map((v) => v.username),
    ]);
    const seen = new Set<string>();
    const newGroups = new Set<string>();

    interface Parsed {
      username: string; password: string | null; fullName: string; phone: string | null; address: string | null; notes: string | null; planId: string; radiusGroup: string;
      service: 'PPPOE' | 'HOTSPOT'; expiresAt: Date | null; balance: Decimal; group: string | null; staticIp: string | null; mac: string | null;
    }
    const results: { row: number; username: string; ok: boolean; error?: RowIssue; password?: string }[] = [];
    const work: { index: number; parsed: Parsed }[] = [];

    body.forEach((r, i) => {
      const row = i + 2; // the file's own line number, counting the header
      const username = cell(r, 'username').toLowerCase();
      const fail = (code: string, message: string) => results.push({ row, username, ok: false, error: { code, message } });
      const user_ = usernameSchema.safeParse(username);
      if (!user_.success) return fail('INVALID_USERNAME', user_.error.issues[0]!.message);
      if (seen.has(username)) return fail('DUPLICATE_IN_FILE', 'This username appears earlier in the file');
      seen.add(username);
      if (taken.has(username)) return fail('USERNAME_TAKEN', 'This username is already in use');
      const fullName = optionalText(100).min(1).safeParse(cell(r, 'fullName'));
      if (!fullName.success) return fail('INVALID_NAME', 'The name is empty or longer than 100 characters');
      const password = cell(r, 'password');
      if (password && !passwordSchema.safeParse(password).success) return fail('INVALID_PASSWORD', 'Use 6-64 printable characters without spaces');
      const planCode = cell(r, 'plan');
      const plan = planCode ? plans.get(planCode.toLowerCase()) : defaultPlan;
      if (!plan) return fail('PLAN_NOT_FOUND', planCode ? `No active plan with the code ${planCode}` : 'The row names no plan and no default plan was given');
      const serviceRaw = cell(r, 'service').toUpperCase();
      const service = serviceRaw === '' ? 'PPPOE' : serviceRaw === 'PPPOE' || serviceRaw === 'HOTSPOT' ? serviceRaw : null;
      if (!service) return fail('INVALID_SERVICE', 'The service is PPPOE or HOTSPOT');
      const expiresRaw = cell(r, 'expires');
      const expiresAt = expiresRaw ? parseExpiry(expiresRaw) : null;
      if (expiresRaw && !expiresAt) return fail('INVALID_EXPIRY', 'Use 2026-12-31, 31/12/2026 or a full date and time');
      const balanceRaw = cell(r, 'balance');
      if (balanceRaw && !/^-?\d{1,12}(\.\d{1,2})?$/.test(balanceRaw)) return fail('INVALID_BALANCE', 'Use a number with at most 2 decimals; a debt is negative');
      const ip = cell(r, 'staticIp');
      if (ip && !z.ipv4().safeParse(ip).success) return fail('INVALID_IP', 'Not an IPv4 address');
      const mac = cell(r, 'mac');
      let macNorm: string | null = null;
      if (mac) {
        try {
          macNorm = normalizeMac(mac);
        } catch {
          return fail('INVALID_MAC', 'Not a MAC address');
        }
      }
      const group = cell(r, 'group');
      if (group && !groups.has(group.toLowerCase())) {
        if (!input.createGroups) return fail('GROUP_NOT_FOUND', `No group named ${group}; create it first or turn on createGroups`);
        newGroups.add(group);
      }
      work.push({
        index: results.length,
        parsed: {
          username, password: password || null, fullName: fullName.data, phone: cell(r, 'phone').slice(0, 30) || null, address: cell(r, 'address').slice(0, 200) || null,
          notes: cell(r, 'notes').slice(0, 500) || null, planId: plan.id, radiusGroup: plan.radiusGroup, service, expiresAt, balance: new Decimal(balanceRaw || 0), group: group || null, staticIp: ip || null, mac: macNorm,
        },
      });
      results.push({ row, username, ok: true });
    });

    await this.limits.assertRoom(tenantId, 'subscribers', work.length); // a check run says so before anything is imported
    if (!input.dryRun) {
      for (const { index, parsed: p } of work) {
        try {
          const generated = p.password ? null : newSubscriberPassword();
          await this.db.$transaction(async (tx) => {
            let groupId: string | null = null;
            if (p.group) {
              groupId = groups.get(p.group.toLowerCase()) ?? null;
              if (!groupId) {
                const made = await tx.subscriberGroup.upsert({ where: { tenantId_name: { tenantId, name: p.group } }, create: { tenantId, name: p.group }, update: {} });
                groupId = made.id;
                groups.set(p.group.toLowerCase(), groupId);
              }
            }
            const now = new Date();
            const open = !!p.expiresAt && p.expiresAt > now;
            const sub = await tx.subscriber.create({
              data: {
                tenantId, resellerId: input.resellerId ?? null, planId: p.planId, username: p.username, fullName: p.fullName, phone: p.phone, address: p.address, notes: p.notes,
                service: p.service, staticIp: p.staticIp, boundMac: p.mac, groupId, balance: p.balance, debtSince: p.balance.lt(0) ? now : null,
                status: !p.expiresAt ? 'PENDING' : open ? 'ACTIVE' : 'EXPIRED', expiresAt: p.expiresAt, activatedAt: p.expiresAt ? now : null,
              },
            });
            await provisionSubscriber(tx, { username: p.username, password: p.password ?? generated!, radiusGroup: p.radiusGroup, staticIp: p.staticIp, mac: p.mac });
            if (p.expiresAt) await setExpiration(tx, [p.username], p.expiresAt);
            if (!open) await blockVouchers(tx, [p.username]); // closed until paid, or because the paid period is over
            if (!p.balance.isZero()) {
              await tx.subscriberEntry.create({
                data: { tenantId, subscriberId: sub.id, kind: p.balance.gt(0) ? 'TOPUP' : 'DEBT', amount: p.balance, balanceAfter: p.balance, note: 'imported opening balance', method: null, idempotencyKey: `import:${sub.id}`, createdBy: user.id },
              });
            }
            await this.audit.record({ tenantId, actor: user.id, action: 'subscriber.import', entity: 'Subscriber', entityId: sub.id, meta: { username: p.username, planId: p.planId, expiresAt: p.expiresAt?.toISOString() ?? null, balance: p.balance.toFixed(2) } }, tx);
          });
          if (generated) results[index]!.password = generated;
        } catch (e) {
          // A name taken between the check and the write, or anything the database refuses: this row only.
          const taken = isUniqueViolation(e);
          results[index] = { row: results[index]!.row, username: p.username, ok: false, error: { code: taken ? 'USERNAME_TAKEN' : 'ERROR', message: taken ? 'This username is already in use' : 'The row could not be saved' } };
        }
      }
    }

    const ok = results.filter((r) => r.ok).length;
    return {
      dryRun: input.dryRun,
      fileError: null,
      summary: { rows: results.length, ok, failed: results.length - ok, newGroups: [...newGroups].sort(), withBalance: work.filter((w) => !w.parsed.balance.isZero()).length, generatedPasswords: input.dryRun ? work.filter((w) => !w.parsed.password).length : results.filter((r) => r.password).length },
      ignoredColumns: ignored,
      rows: results,
    };
  }
}

/** Moving customers in from another system: a CSV in, a per-row report out. */
@Controller('subscribers/import')
export class SubscriberImportController {
  constructor(private readonly imports: SubscriberImportService) {}

  /** Checks a file (the default) or imports it. No one is charged: balances and end dates are taken as they are. */
  @Staff('subscribers.import')
  @Post()
  run(@CurrentUser() user: AuthUser, @Body({ schema: importSchema }) body: ImportBody) {
    return this.imports.import(user, body);
  }
}
