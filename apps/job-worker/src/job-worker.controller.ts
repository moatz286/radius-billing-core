import { Controller, Get } from '@nestjs/common';
import { JobWorkerService } from './job-worker.service.js';

@Controller()
export class JobWorkerController {
  constructor(private readonly jobWorkerService: JobWorkerService) {}

  @Get()
  getHello(): string {
    return this.jobWorkerService.getHello();
  }
}
