import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { DatabaseService } from '@app/database';

@Controller()
export class NetWorkerController {
  constructor(private readonly db: DatabaseService) {}

  /** Liveness: the process is up. */
  @Get('health')
  health() {
    return { status: 'ok' };
  }

  /** Readiness: it can reach the database, which is where its work comes from. */
  @Get('ready')
  async ready() {
    try {
      await this.db.$queryRaw`SELECT 1`;
    } catch {
      throw new ServiceUnavailableException({ status: 'unavailable', database: 'down' });
    }
    return { status: 'ok', database: 'up' };
  }
}
