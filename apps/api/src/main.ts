import { ConsoleLogger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule, ObserveInstrument } from './app.module.js';
import { configureApp } from './app.setup.js';
import { loadEnv } from './config/env.js';
import { setupOpenApi } from './openapi.js';

async function bootstrap() {
  const env = loadEnv(); // a bad environment stops the process here, naming every problem
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    instrument: ObserveInstrument,
    logger: new ConsoleLogger({
      json: env.NODE_ENV === 'production',
      logLevels: ['log', 'warn', 'error', 'fatal'],
      redact: ['password', 'authorization', 'token', 'accessToken'],
    }),
  });
  configureApp(app, env);
  setupOpenApi(app);
  const server = await app.listen(env.PORT, '0.0.0.0');
  // Longer than the load balancer's idle timeout, or it reuses closed connections and answers 502.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
}
await bootstrap();
