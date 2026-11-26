import { StandardSchemaValidationPipe, type INestApplication } from '@nestjs/common';
import type { Env } from './config/env.js';

/** Everything main.ts applies, shared with the tests so they exercise the same app. */
export function configureApp(app: INestApplication, env: Pick<Env, 'CORS_ORIGINS'>): void {
  app.useGlobalPipes(new StandardSchemaValidationPipe());
  app.enableCors({ origin: env.CORS_ORIGINS });
  app.enableShutdownHooks();
}
