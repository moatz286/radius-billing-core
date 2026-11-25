import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@app/database';
import { receiptArWithDate } from './__fixtures__/receipt-ar.js';
import { statementAr } from './__fixtures__/statement-ar.js';
import { PaymentService } from './payment-service.js';
import {
  createPrismaSettleEffect,
  PrismaPaymentUnitOfWork,
} from './prisma-payment-repo.js';
import { parseReceiptOcr } from './receipt-parser.js';
import { creditCandidates, parseStatementOcr } from './statement-parser.js';

// Runs against a real Postgres. Skipped unless TEST_DATABASE_URL is set, e.g.
//   docker run -d -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=radius_test -p 55432:5432 postgres:15
//   TEST_DATABASE_URL=postgresql://postgres:pw@localhost:55432/radius_test npm test
const DB_URL = process.env.TEST_DATABASE_URL;

describe.skipIf(!DB_URL)('payments on Postgres', () => {
  let db: PrismaClient;
  let svc: PaymentService;
  const parsed = parseReceiptOcr(receiptArWithDate); // 50,000.00 / ...001
  const credit = creditCandidates(parseStatementOcr(statementAr).lines).find(
    (l) => l.trxId === '30000000001',
  )!;
  const NOW = new Date('2026-11-25T17:00:00Z');

  beforeAll(async () => {
    // Throwaway database: apply the real migrations, so these tests also check
    // the migration itself (partial indexes, ledger trigger, credit CHECK).
    execSync('npx prisma migrate deploy', {
      env: { ...process.env, DATABASE_URL: DB_URL },
      stdio: 'pipe',
    });
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
    svc = new PaymentService(
      new PrismaPaymentUnitOfWork(db),
      createPrismaSettleEffect(),
      () => NOW,
    );
  }, 120_000); // migrate deploy is slow on a cold start

  afterAll(async () => {
    await db?.$disconnect();
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe(
      'TRUNCATE "AuditLog","BankStatementLine","PaymentReceipt","PaymentReference","Transaction","Reseller","Tenant" CASCADE',
    );
  });

  interface World {
    tenantId: string;
    resellerId: string;
    referenceId: string;
    receiptId: string;
    lineId: string;
  }

  async function seed(o: { purpose?: 'TOPUP' | 'VOUCHER_SALE'; autoSettle?: boolean } = {}): Promise<World> {
    const w = {
      tenantId: randomUUID(),
      resellerId: randomUUID(),
      referenceId: randomUUID(),
      receiptId: randomUUID(),
      lineId: randomUUID(),
    };
    const txId = randomUUID();
    await db.tenant.create({
      data: {
        id: w.tenantId,
        slug: `t-${w.tenantId.slice(0, 8)}`,
        name: 'Test ISP',
        settings: { toAccount: '4000 5000 6000 0001', autoSettleExactMatches: o.autoSettle ?? true },
      },
    });
    await db.reseller.create({
      data: { id: w.resellerId, tenantId: w.tenantId, path: `/${w.resellerId}/`, name: 'R1' },
    });
    await db.transaction.create({
      data: {
        id: txId,
        tenantId: w.tenantId,
        resellerId: w.resellerId,
        type: o.purpose ?? 'TOPUP',
        status: 'PENDING',
        amount: '50000.00',
        idempotencyKey: `idem-${txId}`,
      },
    });
    await db.paymentReference.create({
      data: {
        id: w.referenceId,
        tenantId: w.tenantId,
        transactionId: txId,
        code: 'ABCD2345',
        amount: '50000.00',
        purpose: o.purpose ?? 'TOPUP',
        status: 'AWAITING_REVIEW',
        createdAt: new Date('2026-11-25T16:00:00Z'),
        expiresAt: new Date('2026-11-26T16:00:00Z'),
      },
    });
    await db.paymentReceipt.create({
      data: {
        id: w.receiptId,
        tenantId: w.tenantId,
        referenceId: w.referenceId,
        storageKey: 'receipts/a.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 1000,
        sha256: 'a'.repeat(64),
        claimedTrxId: '30000000001',
        parsed: parsed as object,
      },
    });
    await db.bankStatementLine.create({
      data: {
        id: w.lineId,
        tenantId: w.tenantId,
        imageKey: 'statements/s.jpg',
        postedOn: new Date(`${credit.postedOn}T00:00:00Z`),
        amount: (credit.amountMinor / 100).toFixed(2),
        trxId: credit.trxId,
        rawText: credit.rawText,
        lineHash: credit.lineHash,
        confirmedAt: new Date(),
      },
    });
    return w;
  }

  it('settles a top-up: reference, receipt, line, wallet, ledger and audit all change together', async () => {
    const w = await seed();
    const r = await svc.tryAutoSettle(w.receiptId);
    expect(r).toMatchObject({ outcome: 'settled', statementLineId: w.lineId });

    const ref = await db.paymentReference.findUniqueOrThrow({ where: { id: w.referenceId } });
    const rcpt = await db.paymentReceipt.findUniqueOrThrow({ where: { id: w.receiptId } });
    const line = await db.bankStatementLine.findUniqueOrThrow({ where: { id: w.lineId } });
    const reseller = await db.reseller.findUniqueOrThrow({ where: { id: w.resellerId } });
    const ledger = await db.transaction.findUniqueOrThrow({ where: { id: ref.transactionId } });
    expect(ref.status).toBe('PAID');
    expect(rcpt).toMatchObject({ decision: 'APPROVED', reviewedBy: 'system' });
    expect(line).toMatchObject({ status: 'MATCHED', receiptId: w.receiptId });
    expect(reseller.balance.toString()).toBe('50000');
    expect(ledger.status).toBe('SUCCEEDED');
    expect(ledger.balanceAfter?.toString()).toBe('50000');
    const audit = await db.auditLog.findMany({ where: { entityId: w.referenceId } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'payment.settled', actor: 'system' });
  });

  it('credits the wallet once when two settles race', async () => {
    const w = await seed();
    const results = await Promise.all([
      svc.tryAutoSettle(w.receiptId),
      svc.tryAutoSettle(w.receiptId),
      svc.tryAutoSettle(w.receiptId),
    ]);
    expect(results.filter((r) => r.outcome === 'settled')).toHaveLength(1);
    const reseller = await db.reseller.findUniqueOrThrow({ where: { id: w.resellerId } });
    expect(reseller.balance.toString()).toBe('50000');
    expect(await db.auditLog.count()).toBe(1);
  });

  it('an admin approval racing an auto-settle still pays once', async () => {
    const w = await seed();
    const out = await Promise.allSettled([
      svc.tryAutoSettle(w.receiptId),
      svc.approve(w.receiptId, randomUUID()),
    ]);
    expect(out.every((o) => o.status === 'fulfilled')).toBe(true);
    const reseller = await db.reseller.findUniqueOrThrow({ where: { id: w.resellerId } });
    expect(reseller.balance.toString()).toBe('50000');
  });

  it('rolls everything back when the settle effect fails', async () => {
    const w = await seed({ purpose: 'VOUCHER_SALE' }); // no handler registered
    await expect(svc.tryAutoSettle(w.receiptId)).rejects.toThrow('No handler');
    const ref = await db.paymentReference.findUniqueOrThrow({ where: { id: w.referenceId } });
    const rcpt = await db.paymentReceipt.findUniqueOrThrow({ where: { id: w.receiptId } });
    const line = await db.bankStatementLine.findUniqueOrThrow({ where: { id: w.lineId } });
    expect(ref.status).toBe('AWAITING_REVIEW');
    expect(rcpt.decision).toBe('PENDING');
    expect(line.status).toBe('UNMATCHED');
    expect(await db.auditLog.count()).toBe(0);
  });

  it('leaves the payment for an admin when auto-settle is off, and saves the checks', async () => {
    const w = await seed({ autoSettle: false });
    expect(await svc.tryAutoSettle(w.receiptId)).toMatchObject({ outcome: 'review' });
    const rcpt = await db.paymentReceipt.findUniqueOrThrow({ where: { id: w.receiptId } });
    expect(Array.isArray(rcpt.reviewNotes)).toBe(true);
    expect((await db.reseller.findUniqueOrThrow({ where: { id: w.resellerId } })).balance.toString()).toBe('0');
  });

  it('settles when the statement line is confirmed after the receipt', async () => {
    const w = await seed();
    await db.bankStatementLine.update({ where: { id: w.lineId }, data: { confirmedAt: null } });
    expect(await svc.tryAutoSettle(w.receiptId)).toMatchObject({ outcome: 'review' });
    await db.bankStatementLine.update({ where: { id: w.lineId }, data: { confirmedAt: new Date() } });
    const line = (await new PrismaPaymentUnitOfWork(db).run((repo) =>
      repo.findStatementLines(w.tenantId, '30000000001'),
    ))[0];
    const results = await svc.onStatementConfirmed(w.tenantId, [line]);
    expect(results.get(w.receiptId)).toMatchObject({ outcome: 'settled' });
  });

  it('keeps amounts exact to the minor unit', async () => {
    const w = await seed();
    await db.paymentReference.update({ where: { id: w.referenceId }, data: { amount: '50000.50' } });
    const [ref] = await new PrismaPaymentUnitOfWork(db).run(async (repo) => [
      await repo.getReference(w.referenceId, false),
    ]);
    expect(ref?.amountMinor).toBe(5000050);
  });

  describe('first migration: radacct, triggers and constraints', () => {
    it('has monthly partitions around now plus a default partition', async () => {
      const rows = await db.$queryRaw<{ relname: string }[]>`
        SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
        WHERE i.inhparent = 'radacct'::regclass ORDER BY 1`;
      const names = rows.map((r) => r.relname);
      expect(names).toContain('radacct_default');
      expect(names.filter((n) => /^radacct_p\d{6}$/.test(n)).length).toBeGreaterThanOrEqual(4);
      const again = await db.$queryRaw<{ n: number }[]>`SELECT radacct_ensure_partitions(3) AS n`;
      expect(again[0].n).toBe(0); // idempotent
    });

    it('routes accounting rows to a partition and counts a closed session once', async () => {
      const user = `CODE${Date.now()}`;
      await db.$executeRaw`DELETE FROM voucher_usage WHERE username = ${user}`;
      await db.$executeRaw`
        INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime)
        VALUES ('s1', ${'u' + user}, ${user}, '10.200.1.2', now())`;
      const [row] = await db.$queryRaw<{ part: string }[]>`
        SELECT tableoid::regclass::text AS part FROM radacct WHERE username = ${user}`;
      expect(row.part).toMatch(/^radacct_p\d{6}$/);
      await db.$executeRaw`
        UPDATE radacct SET acctstoptime = now(), acctinputoctets = 1000,
          acctoutputoctets = 2000, acctsessiontime = 60 WHERE username = ${user}`;
      const usage = await db.voucherUsage.findUniqueOrThrow({ where: { username: user } });
      expect(Number(usage.closedOctets)).toBe(3000);
      expect(usage.closedSeconds).toBe(60);
    });

    it('lets a PENDING ledger row settle once, then freezes it', async () => {
      const w = await seed();
      const ledger = (await db.paymentReference.findUniqueOrThrow({ where: { id: w.referenceId } })).transactionId;
      await db.transaction.update({ where: { id: ledger }, data: { status: 'SUCCEEDED' } });
      await expect(db.transaction.update({ where: { id: ledger }, data: { status: 'FAILED' } })).rejects.toThrow();
      await expect(db.transaction.delete({ where: { id: ledger } })).rejects.toThrow();
    });

    it('rejects changing a ledger amount even while PENDING', async () => {
      const w = await seed();
      const ledger = (await db.paymentReference.findUniqueOrThrow({ where: { id: w.referenceId } })).transactionId;
      await expect(db.transaction.update({ where: { id: ledger }, data: { amount: '1.00' } })).rejects.toThrow();
    });

    it('stops a reseller spending past the credit limit', async () => {
      const w = await seed();
      await expect(
        db.reseller.update({ where: { id: w.resellerId }, data: { balance: '-1.00' } }),
      ).rejects.toThrow();
    });
  });

  describe('partial unique indexes', () => {
    const base = (w: World, over: Record<string, unknown>) => ({
      tenantId: w.tenantId,
      referenceId: w.referenceId,
      storageKey: 'k',
      mimeType: 'image/png',
      sizeBytes: 1,
      parsed: {},
      ...over,
    });

    it('rejects a second live receipt with the same Trx. ID or file hash', async () => {
      const w = await seed();
      await expect(
        db.paymentReceipt.create({ data: base(w, { sha256: 'b'.repeat(64), claimedTrxId: '30000000001' }) }),
      ).rejects.toThrow();
      await expect(
        db.paymentReceipt.create({ data: base(w, { sha256: 'a'.repeat(64), claimedTrxId: '30000000777' }) }),
      ).rejects.toThrow();
    });

    it('allows a corrected upload once the first receipt is rejected', async () => {
      const w = await seed();
      await svc.reject(w.receiptId, randomUUID(), 'blurry');
      await expect(
        db.paymentReceipt.create({ data: base(w, { sha256: 'a'.repeat(64), claimedTrxId: '30000000001' }) }),
      ).resolves.toBeTruthy();
    });
  });
});
