import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { DatabaseService } from '@app/database';
import { runSessionCommands, udpSender, type RunnerReport } from '@app/radius';
import { parseCoaConfig } from './coa-config.js';

/** Delivers queued disconnects and limit changes to the devices, as soon as they appear. */
@Injectable()
export class CommandDeliveryService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(CommandDeliveryService.name);
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private inFlight: Promise<unknown> = Promise.resolve();

  constructor(private readonly db: DatabaseService) {}

  onApplicationBootstrap(): void {
    const config = parseCoaConfig(process.env); // a bad setting stops the worker at startup
    this.logger.log(`Delivering device commands every ${config.pollMs} ms (port ${config.port}, up to ${config.maxAttempts} tries).`);
    this.schedule(config.pollMs);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.inFlight; // let the batch in progress finish: its commands are already claimed
  }

  /** One pass: everything due. Also what the tests call. */
  async deliverOnce(): Promise<RunnerReport> {
    const config = parseCoaConfig(process.env);
    const report = await runSessionCommands(this.db, {
      sender: udpSender({ port: config.port, timeoutMs: config.timeoutMs }),
      batchSize: config.batchSize,
      maxAttempts: config.maxAttempts,
    });
    if (report.claimed > 0) {
      this.logger.log(
        `Device commands: ${report.acked} done, ${report.gone} already over, ${report.rejected} refused, ${report.retrying} to retry, ${report.failed} failed.`,
      );
    }
    if (report.failed > 0) this.logger.error(`${report.failed} device command(s) failed for good; see the session commands list.`);
    return report;
  }

  private schedule(pollMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      // A full batch means more is waiting: go again at once instead of sleeping.
      this.inFlight = this.deliverOnce()
        .then((r) => r.claimed >= parseCoaConfig(process.env).batchSize)
        .catch((e: unknown) => {
          this.logger.error(`Delivering device commands failed: ${e instanceof Error ? e.message : String(e)}`);
          return false;
        })
        .then((more) => this.schedule(more ? 0 : pollMs));
    }, pollMs);
  }
}
