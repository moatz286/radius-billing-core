import { ConsoleLogger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NetWorkerModule } from './net-worker.module.js';

async function bootstrap() {
  const app = await NestFactory.create(NetWorkerModule, {
    logger: new ConsoleLogger({ json: process.env.NODE_ENV === 'production', logLevels: ['log', 'warn', 'error', 'fatal'] }),
  });
  app.enableShutdownHooks(); // finish the batch in hand on SIGTERM
  await app.listen(process.env.PORT ?? 3000, '0.0.0.0');
}
await bootstrap();
