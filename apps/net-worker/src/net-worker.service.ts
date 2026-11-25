import { Injectable } from '@nestjs/common';

@Injectable()
export class NetWorkerService {
  getHello(): string {
    return 'Hello World!';
  }
}
