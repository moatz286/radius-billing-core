import { Injectable } from '@nestjs/common';

@Injectable()
export class JobWorkerService {
  getHello(): string {
    return 'Hello World!';
  }
}
