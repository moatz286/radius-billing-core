import type { PrismaClient } from '@app/database';
import { changeSessionLimits, disconnectSession, type CoaOutcome, type SessionLimits, type SessionRef } from './coa.js';

export interface CommandSender {
  disconnect(host: string, secret: string, session: SessionRef): Promise<CoaOutcome>;
  changeLimits(host: string, secret: string, session: SessionRef, limits: SessionLimits): Promise<CoaOutcome>;
}

/** The real thing: RADIUS over UDP to the device's tunnel address. */
export const udpSender = (o: { port?: number; timeoutMs?: number } = {}): CommandSender => ({
  disconnect: (host, secret, session) => disconnectSession(host, secret, session, o),
  changeLimits: (host, secret, session, limits) => changeSessionLimits(host, secret, session, limits, o),
});

export interface RunnerOptions {
  sender?: CommandSender;
  /** Commands handled per call. */
  batchSize?: number;
  /** Tries before a command is given up on. */
  maxAttempts?: number;
  /** A command claimed longer ago than this was lost with its worker and is taken again. */
  claimTimeoutSeconds?: number;
  /** Devices contacted at the same time. */
  concurrency?: number;
}

export interface RunnerReport {
  claimed: number;
  acked: number;
  gone: number;
  rejected: number;
  retrying: number;
  failed: number;
}

interface Claimed {
  id: string;
  kind: 'DISCONNECT' | 'SET_LIMITS';
  username: string;
  acctSessionId: string;
  nasIp: string;
  payload: { rateLimit?: string; sessionTimeout?: number } | null;
  attempts: number;
}

/** Wait before try n+1: 30 s, 1 min, 2 min, ... never more than 10 minutes. */
export const backoffSeconds = (attempts: number): number => Math.min(30 * 2 ** Math.max(0, attempts - 1), 600);

/**
 * Delivers queued commands to devices. Several workers may run at once: a command is claimed with
 * FOR UPDATE SKIP LOCKED, so each is handled by one. A command that cannot be delivered is retried
 * with a growing delay and finally marked FAILED, never dropped.
 */
export async function runSessionCommands(db: PrismaClient, o: RunnerOptions = {}): Promise<RunnerReport> {
  const sender = o.sender ?? udpSender();
  const batchSize = o.batchSize ?? 20;
  const maxAttempts = o.maxAttempts ?? 5;
  const claimTimeout = o.claimTimeoutSeconds ?? 120;
  const report: RunnerReport = { claimed: 0, acked: 0, gone: 0, rejected: 0, retrying: 0, failed: 0 };

  const claimed = await db.$queryRaw<Claimed[]>`
    UPDATE "SessionCommand" c
    SET status = 'CLAIMED', "claimedAt" = now(), attempts = c.attempts + 1
    WHERE c.id IN (
      SELECT id FROM "SessionCommand"
      WHERE (status = 'PENDING' AND "nextAttemptAt" <= now())
         OR (status = 'CLAIMED' AND "claimedAt" < now() - make_interval(secs => ${claimTimeout}))
      ORDER BY "createdAt" LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED)
    RETURNING c.id, c.kind::text AS kind, c.username, c."acctSessionId", c."nasIp", c.payload, c.attempts`;
  report.claimed = claimed.length;

  const finish = (id: string, status: 'ACKED' | 'GONE' | 'REJECTED' | 'FAILED', lastError: string | null) =>
    db.sessionCommand.update({ where: { id }, data: { status, lastError, finishedAt: new Date() } });

  const handle = async (c: Claimed): Promise<void> => {
    const device = await db.nasDevice.findFirst({ where: { nasname: c.nasIp, isActive: true } });
    if (!device) {
      report.failed++;
      return void (await finish(c.id, 'FAILED', 'No active device with this address'));
    }
    // The session may have ended while the command waited: nothing to do, and no packet to send.
    const [open] = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM radacct WHERE acctsessionid = ${c.acctSessionId} AND username = ${c.username} AND acctstoptime IS NULL`;
    if (open.n === 0) {
      report.gone++;
      return void (await finish(c.id, 'GONE', 'The session had already ended'));
    }
    const ref: SessionRef = { username: c.username, sessionId: c.acctSessionId };
    try {
      const outcome =
        c.kind === 'DISCONNECT'
          ? await sender.disconnect(device.tunnelIp, device.secret, ref)
          : await sender.changeLimits(device.tunnelIp, device.secret, ref, c.payload ?? {});
      if (outcome.result === 'ack') {
        report.acked++;
        await finish(c.id, 'ACKED', null);
      } else if (outcome.result === 'gone') {
        report.gone++;
        await finish(c.id, 'GONE', 'The device has no such session');
      } else {
        report.rejected++;
        await finish(c.id, 'REJECTED', `The device refused (Error-Cause ${outcome.errorCause ?? 'none'})`);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (c.attempts >= maxAttempts) {
        report.failed++;
        await finish(c.id, 'FAILED', `${message} (gave up after ${c.attempts} tries)`);
      } else {
        report.retrying++;
        await db.sessionCommand.update({
          where: { id: c.id },
          data: { status: 'PENDING', lastError: message, nextAttemptAt: new Date(Date.now() + backoffSeconds(c.attempts) * 1000) },
        });
      }
    }
  };

  const width = o.concurrency ?? 10;
  for (let i = 0; i < claimed.length; i += width) await Promise.all(claimed.slice(i, i + width).map(handle));
  return report;
}
