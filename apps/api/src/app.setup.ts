import { StandardSchemaValidationPipe, type INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Env } from './config/env.js';

/** Everything main.ts applies, shared with the tests so they exercise the same app. */
export function configureApp(app: INestApplication, env: Pick<Env, 'CORS_ORIGINS'>): void {
  // Cloud Run's front end: req.ip is the client, not the proxy. The throttler counts by it.
  (app as NestExpressApplication).set('trust proxy', 1);
  // Receipt uploads send the image itself as the body; 6 MB leaves room over the 5 MB rule
  // so the handler, not the parser, gives the clear error.
  (app as NestExpressApplication).useBodyParser('raw', { type: ['image/jpeg', 'image/png', 'image/webp'], limit: '6mb' });
  // Keep the exact bytes of a JSON body on req.rawBody: a webhook's signature is over them, and
  // re-serialising parsed JSON would not reproduce them.
  // body-parser passes `verify` through; Nest's option type just does not list it.
  (app as NestExpressApplication).useBodyParser('json', {
    limit: '1mb',
    verify: (req: unknown, _res: unknown, buf: Buffer) => {
      (req as { rawBody?: Buffer }).rawBody = buf;
    },
  } as never);
  app.useGlobalPipes(new StandardSchemaValidationPipe());
  app.enableCors({ origin: env.CORS_ORIGINS });
  app.enableShutdownHooks();
}
