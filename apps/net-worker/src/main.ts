import { NestFactory } from '@nestjs/core';
import { NetWorkerModule } from './net-worker.module.js';

async function bootstrap() {
  const app = await NestFactory.create(NetWorkerModule);
  await app.listen(process.env.PORT ?? 3000);
}
await bootstrap();
