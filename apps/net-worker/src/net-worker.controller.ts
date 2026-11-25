import { Controller, Get } from '@nestjs/common';
import { NetWorkerService } from './net-worker.service.js';

@Controller()
export class NetWorkerController {
  constructor(private readonly netWorkerService: NetWorkerService) {}

  @Get()
  getHello(): string {
    return this.netWorkerService.getHello();
  }
}
