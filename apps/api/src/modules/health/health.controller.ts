import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { Public } from '@nestjs/authentication';
import { SkipThrottle } from '@nestjs/throttler';
import { DatabaseService } from '@app/database';

@Public()
@SkipThrottle()
@Controller()
export class HealthController {
  constructor(private readonly db: DatabaseService) {}

  /** Liveness: the process is up. Never touches the database. */
  @Get('health')
  health() {
    return { status: 'ok' };
  }

  /** Readiness: it can serve, which needs the database. */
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
