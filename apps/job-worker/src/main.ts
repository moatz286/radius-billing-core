import { NestFactory } from '@nestjs/core';
import { JobWorkerModule } from './job-worker.module.js';

async function bootstrap() {
  const app = await NestFactory.create(JobWorkerModule);
  await app.listen(process.env.port ?? 3000);
}
await bootstrap();
