import { execSync } from 'node:child_process';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from './generated/client.js';
import {
  reapAlerts,
  reapStaleSessions,
  staleThresholdSeconds,
  type ReapOptions,
  type ReapReport,
} from './stale-sessions.js';

describe('reapAlerts', () => {
  const report = (o: Partial<ReapReport>): ReapReport => ({
    skipped: false, dryRun: false, reaped: 0, byNas: [], moreRemaining: false, ...o,
  });
  it('is quiet below the threshold, when skipped, and in a dry run', () => {
    expect(reapAlerts(report({ reaped: 99 }), 100)).toEqual([]);
    expect(reapAlerts(report({ skipped: true, reaped: 500 }), 100)).toEqual([]);
    expect(reapAlerts(report({ dryRun: true, reaped: 500 }), 100)).toEqual([]);
  });
  it('names the worst NAS devices when many sessions were lost at once', () => {
    const a = reapAlerts(report({ reaped: 150, byNas: [{ nas: '10.200.1.2', count: 120 }, { nas: '10.200.1.3', count: 30 }] }), 100);
    expect(a).toHaveLength(1);
    expect(a[0]).toContain('150 stale sessions');
    expect(a[0]).toContain('10.200.1.2 (120), 10.200.1.3 (30)');
  });
});

// Needs a real Postgres: TEST_DATABASE_URL=postgresql://postgres:pw@pg:5432/radius_test
const PG = process.env.TEST_DATABASE_URL;
const DB_NAME = 'radius_reap_test';

describe.skipIf(!PG)('reapStaleSessions', () => {
  let db: PrismaClient;
  let url: string;
  let seq = 0;
  const NOW = new Date('2024-02-20T12:00:00Z');
  const STALE = 20 * 60; // 20 minutes

  const connect = async () => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    return c;
  };
  const reap = (o: Partial<ReapOptions> = {}) =>
    reapStaleSessions({ db, connect }, { staleAfterSeconds: STALE, now: NOW, ...o });

  /** Minutes before NOW as an ISO instant. */
  const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();

  async function session(o: {
    id?: string; start: string; upd?: string | null; stop?: string | null; nas?: string;
    user?: string; secs?: number | null; inb?: number; outb?: number;
  }) {
    seq++;
    const id = o.id ?? `u${seq}`;
    await db.$executeRawUnsafe(
      `INSERT INTO radacct (acctsessionid, acctuniqueid, username, nasipaddress, acctstarttime, acctupdatetime,
                            acctstoptime, acctsessiontime, acctinputoctets, acctoutputoctets)
       VALUES ($1, $1, $2, $3::inet, $4::timestamptz, $5::timestamptz, $6::timestamptz, $7, $8, $9)`,
      id, o.user ?? 'CODE1', o.nas ?? '10.200.1.2', o.start, o.upd ?? null, o.stop ?? null,
      o.secs === undefined ? null : o.secs, o.inb ?? 0, o.outb ?? 0,
    );
    return id;
  }
  const row = async (id: string) =>
    (await db.$queryRawUnsafe<{ stop: string | null; secs: string | null; cause: string | null }[]>(
      `SELECT to_char(acctstoptime AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS stop,
              acctsessiontime::text AS secs, acctterminatecause AS cause FROM radacct WHERE acctuniqueid = $1`, id))[0];
  const usageFor = async (user: string) =>
    (await db.$queryRawUnsafe<{ closed_octets: string; closed_seconds: number }[]>(
      `SELECT closed_octets::text, closed_seconds FROM voucher_usage WHERE username = $1`, user))[0];

  beforeAll(async () => {
    const admin = new PrismaClient({ adapter: new PrismaPg({ connectionString: PG }) });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE ${DB_NAME}`);
    await admin.$disconnect();
    const u = new URL(PG!);
    u.pathname = `/${DB_NAME}`;
    url = u.toString();
    execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  beforeEach(async () => {
    for (const { relname } of await db.$queryRaw<{ relname: string }[]>`
      SELECT relname FROM pg_class WHERE relname ~ '^radacct_p20(2[0-4])[0-9]{2}$'`) {
      await db.$executeRawUnsafe(`DROP TABLE IF EXISTS "${relname}"`);
    }
    await db.$executeRawUnsafe('TRUNCATE radacct, voucher_usage');
    await db.$executeRawUnsafe('DELETE FROM "Plan"');
    // Khartoum January and February 2024.
    await db.$executeRawUnsafe(`CREATE TABLE radacct_p202401 PARTITION OF radacct FOR VALUES FROM ('2023-12-31 22:00:00+00') TO ('2024-01-31 22:00:00+00')`);
    await db.$executeRawUnsafe(`CREATE TABLE radacct_p202402 PARTITION OF radacct FOR VALUES FROM ('2024-01-31 22:00:00+00') TO ('2024-02-29 22:00:00+00')`);
  });

  it('closes only sessions with no sign of life for the threshold, at their last sign of life', async () => {
    const stale = await session({ start: ago(120), upd: ago(30), secs: 5400, inb: 1000, outb: 2000 });
    const fresh = await session({ start: ago(120), upd: ago(10), secs: 6600 });
    const silent = await session({ start: ago(25) }); // no interim ever arrived
    const closed = await session({ start: ago(300), stop: ago(200), secs: 100 });
    const r = await reap();
    expect(r).toMatchObject({ skipped: false, dryRun: false, reaped: 2, moreRemaining: false });

    expect(await row(stale)).toEqual({ stop: ago(30).replace('.000Z', 'Z'), secs: '5400', cause: 'Lost-Service' });
    expect(await row(silent)).toEqual({ stop: ago(25).replace('.000Z', 'Z'), secs: '0', cause: 'Lost-Service' }); // started, never heard from
    expect((await row(fresh)).stop).toBeNull();
    expect(await row(closed)).toEqual({ stop: ago(200).replace('.000Z', 'Z'), secs: '100', cause: null }); // untouched
  });

  it('counts the usage once, through the radacct stop trigger', async () => {
    await session({ start: ago(120), upd: ago(30), secs: 5400, inb: 1000, outb: 2000 });
    await reap();
    expect(await usageFor('CODE1')).toEqual({ closed_octets: '3000', closed_seconds: 5400 });
    await reap();
    expect(await usageFor('CODE1')).toEqual({ closed_octets: '3000', closed_seconds: 5400 });
  });

  it('works across partitions', async () => {
    const jan = await session({ start: '2024-01-10T10:00:00Z', upd: '2024-01-10T11:00:00Z', secs: 3600 });
    const feb = await session({ start: ago(120), upd: ago(30), secs: 5400 });
    expect((await reap()).reaped).toBe(2);
    expect((await row(jan)).cause).toBe('Lost-Service');
    expect((await row(feb)).cause).toBe('Lost-Service');
  });

  it('reports the worst NAS devices first', async () => {
    for (let i = 0; i < 3; i++) await session({ start: ago(120), upd: ago(40), nas: '10.200.1.9' });
    await session({ start: ago(120), upd: ago(40), nas: '10.200.1.2' });
    const r = await reap();
    expect(r.byNas).toEqual([{ nas: '10.200.1.9', count: 3 }, { nas: '10.200.1.2', count: 1 }]);
  });

  it('stops at maxPerRun, says there is more, and the next run finishes', async () => {
    for (let i = 0; i < 25; i++) await session({ start: ago(120), upd: ago(40 + i) });
    const first = await reap({ batchSize: 10, maxPerRun: 15 });
    expect(first).toMatchObject({ reaped: 15, moreRemaining: true });
    const second = await reap({ batchSize: 10, maxPerRun: 100 });
    expect(second).toMatchObject({ reaped: 10, moreRemaining: false });
  });

  it('closes the longest-silent sessions first', async () => {
    const oldest = await session({ start: ago(300), upd: ago(200) });
    const newer = await session({ start: ago(300), upd: ago(30) });
    await reap({ batchSize: 1, maxPerRun: 1 });
    expect((await row(oldest)).stop).not.toBeNull();
    expect((await row(newer)).stop).toBeNull();
  });

  it('leaves a session alone while FreeRADIUS holds its row, and takes it next run', async () => {
    const busy = await session({ start: ago(120), upd: ago(30) });
    const other = await session({ start: ago(120), upd: ago(30) });
    const writer = await connect();
    try {
      await writer.query('BEGIN');
      await writer.query('SELECT 1 FROM radacct WHERE acctuniqueid = $1 FOR UPDATE', [busy]); // an interim update in flight
      const r = await reap();
      expect(r.reaped).toBe(1);
      expect((await row(busy)).stop).toBeNull();
      expect((await row(other)).stop).not.toBeNull();
    } finally {
      await writer.query('COMMIT');
      await writer.end();
    }
    expect((await reap()).reaped).toBe(1);
    expect((await row(busy)).stop).not.toBeNull();
  });

  it('a session that was updated after being picked up is not closed', async () => {
    const id = await session({ start: ago(120), upd: ago(30) });
    await db.$executeRawUnsafe(`UPDATE radacct SET acctupdatetime = $2::timestamptz WHERE acctuniqueid = $1`, id, ago(1));
    expect((await reap()).reaped).toBe(0);
  });

  it('dry run counts but changes nothing', async () => {
    const id = await session({ start: ago(120), upd: ago(30) });
    const r = await reap({ dryRun: true });
    expect(r).toMatchObject({ dryRun: true, reaped: 1, byNas: [{ nas: '10.200.1.2', count: 1 }] });
    expect((await row(id)).stop).toBeNull();
    expect(await usageFor('CODE1')).toBeUndefined();
  });

  it('lets only one run proceed at a time: a run that finds another holding the lock skips, and touches nothing', async () => {
    for (let i = 0; i < 5; i++) await session({ start: ago(120), upd: ago(40) });
    // Another run, held open by the test itself, so there is no race to win.
    const other = await connect();
    try {
      expect((await other.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock(hashtext('reap_sessions')) AS ok`)).rows[0].ok).toBe(true);
      const results = await Promise.all([reap(), reap(), reap()]);
      expect(results.every((r) => r.skipped && r.reaped === 0)).toBe(true);
      expect((await reap({ dryRun: true })).skipped).toBe(true);
    } finally {
      await other.query('SELECT pg_advisory_unlock_all()');
      await other.end();
    }
    // With the lock free again the work is done, once.
    const after = await reap();
    expect(after).toMatchObject({ skipped: false, reaped: 5 });
  });

  it('never reaps a session twice when runs overlap, however they interleave', async () => {
    for (let i = 0; i < 5; i++) await session({ start: ago(120), upd: ago(40) });
    const results = await Promise.all([reap(), reap(), reap()]);
    // Some may skip and some may run one after another; either way each session is closed exactly once.
    expect(results.reduce((n, r) => n + r.reaped, 0)).toBe(5);
  });

  it('rejects unusable options', async () => {
    await expect(reap({ staleAfterSeconds: 30 })).rejects.toThrow(RangeError);
    await expect(reap({ batchSize: 0 })).rejects.toThrow(RangeError);
    await expect(reap({ maxPerRun: 0 })).rejects.toThrow(RangeError);
  });

  describe('staleThresholdSeconds', () => {
    const plan = (code: string, interimInterval: number, isActive = true) =>
      db.plan.create({
        data: {
          tenantId: '11111111-1111-1111-1111-111111111111', code, name: code, price: '1.00',
          validitySeconds: 3600, downKbps: 1000, upKbps: 1000, interimInterval, isActive, radiusGroup: `plan_${code}`,
        },
      });

    it('uses the configured value when no plan needs longer', async () => {
      expect(await staleThresholdSeconds(db, 1200)).toBe(1200);
      await plan('a', 300);
      expect(await staleThresholdSeconds(db, 1200)).toBe(1200); // 3 x 300 + 60 = 960
    });

    it('is never shorter than three missed updates of the slowest active plan', async () => {
      await plan('slow', 600);
      expect(await staleThresholdSeconds(db, 1200)).toBe(1860);
    });

    it('ignores inactive plans', async () => {
      await plan('retired', 3600, false);
      expect(await staleThresholdSeconds(db, 1200)).toBe(1200);
    });
  });
});
