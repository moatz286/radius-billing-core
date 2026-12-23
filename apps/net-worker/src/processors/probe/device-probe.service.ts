import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { CryptoService } from '@app/crypto';
import { DatabaseService } from '@app/database';
import { probeRouter, RouterOsError } from '@app/mikrotik';
import { parseProbeConfig } from './probe-config.js';

const SAMPLE_RETENTION_DAYS = 7;

/**
 * The hub writes every tunnel's last handshake each minute. When it says a tunnel is down there is nothing to connect to, and waiting
 * for the timeout on each such router would hold up the ones that work. An old or missing report says nothing, so those are tried.
 */
export function tunnelIsDown(d: { wgCheckedAt: Date | null; wgHandshakeAt: Date | null }, now = Date.now()): boolean {
  if (!d.wgCheckedAt || now - d.wgCheckedAt.getTime() > 5 * 60_000) return false;
  return !d.wgHandshakeAt || now - d.wgHandshakeAt.getTime() > 15 * 60_000;
}

export interface ProbeReport {
  probed: number;
  ok: number;
  failed: number;
  skipped: boolean;
}

/**
 * Looks at every router that has API credentials, on a timer, and records what it found on the device
 * row. Only the net-worker can do this: it is the one that has a route to the WireGuard tunnels.
 * The API reads the result; nothing waits on a router.
 */
@Injectable()
export class DeviceProbeService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(DeviceProbeService.name);
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private inFlight: Promise<unknown> = Promise.resolve();
  private warnedNoKey = false;
  private lastPrune = 0;

  constructor(
    private readonly db: DatabaseService,
    private readonly crypto: CryptoService,
  ) {}

  onApplicationBootstrap(): void {
    const config = parseProbeConfig(process.env); // a bad setting stops the worker at startup
    this.logger.log(`Probing routers every ${config.intervalMs} ms (${config.tls ? 'TLS' : 'plain API'}, ${config.concurrency} at a time).`);
    this.schedule(config.intervalMs);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.inFlight;
  }

  /** One pass over every active router with credentials. Also what the tests call. */
  async probeOnce(): Promise<ProbeReport> {
    const config = parseProbeConfig(process.env);
    const devices = await this.db.nasDevice.findMany({
      where: { isActive: true, apiUser: { not: null }, apiPassEnc: { not: null } },
      orderBy: { id: 'asc' },
    });
    if (devices.length > 0 && !this.crypto.isConfigured) {
      if (!this.warnedNoKey) this.logger.error('SECRET_ENCRYPTION_KEY is not set, so router passwords cannot be read: no router is being probed.');
      this.warnedNoKey = true;
      return { probed: 0, ok: 0, failed: 0, skipped: true };
    }
    const report: ProbeReport = { probed: 0, ok: 0, failed: 0, skipped: false };
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < devices.length; i = next++) {
        const d = devices[i]!;
        report.probed++;
        try {
          if (tunnelIsDown(d)) throw new RouterOsError('The tunnel is down', 'unreachable');
          const h = await probeRouter({
            host: d.tunnelIp,
            port: d.apiPort,
            user: d.apiUser!,
            password: this.crypto.decrypt(d.apiPassEnc!),
            tls: config.tls,
            timeoutMs: config.timeoutMs,
          });
          const now = new Date();
          await this.db.nasDevice.update({
            where: { id: d.id },
            data: { lastSeenAt: now, lastProbeAt: now, probeOk: true, probeError: null, rosVersion: h.version, boardName: h.boardName, uptimeSeconds: h.uptimeSeconds, cpuLoad: h.cpuLoad },
          });
          await this.db.nasProbeSample.create({ data: { nasId: d.id, at: now, ok: true, cpuLoad: h.cpuLoad, uptimeSeconds: h.uptimeSeconds } });
          report.ok++;
        } catch (e) {
          report.failed++;
          // The message never holds the password: RouterOsError texts are written without it, and a
          // decryption failure's text names no secret.
          const error = (e instanceof RouterOsError ? e.message : `Could not probe: ${(e as Error).message}`).slice(0, 200);
          const at = new Date();
          await this.db.nasDevice.update({ where: { id: d.id }, data: { lastProbeAt: at, probeOk: false, probeError: error } });
          await this.db.nasProbeSample.create({ data: { nasId: d.id, at, ok: false, error } });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(config.concurrency, devices.length) }, worker));
    await this.pruneSamples();
    if (report.failed > 0) this.logger.warn(`Router probe: ${report.ok} answered, ${report.failed} did not.`);
    return report;
  }

  /** The monitoring history is kept for a week; checked once an hour. */
  private async pruneSamples(): Promise<void> {
    const now = Date.now();
    if (now - this.lastPrune < 3_600_000) return;
    this.lastPrune = now;
    const { count } = await this.db.nasProbeSample.deleteMany({ where: { at: { lt: new Date(now - SAMPLE_RETENTION_DAYS * 86_400_000) } } });
    if (count > 0) this.logger.log(`Removed ${count} old router probe samples.`);
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.inFlight = this.probeOnce()
        .catch((e: unknown) => this.logger.error(`Probing routers failed: ${e instanceof Error ? e.message : String(e)}`))
        .then(() => this.schedule(ms));
    }, ms);
  }
}
