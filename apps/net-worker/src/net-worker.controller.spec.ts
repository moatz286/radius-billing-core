import { Test, TestingModule } from '@nestjs/testing';
import { NetWorkerController } from './net-worker.controller.js';
import { NetWorkerService } from './net-worker.service.js';

describe('NetWorkerController', () => {
  let netWorkerController: NetWorkerController;

  beforeEach(async () => {
    const app: TestingModule = await Test.createTestingModule({
      controllers: [NetWorkerController],
      providers: [NetWorkerService],
    }).compile();

    netWorkerController = app.get<NetWorkerController>(NetWorkerController);
  });

  describe('root', () => {
    it('should return "Hello World!"', () => {
      expect(netWorkerController.getHello()).toBe('Hello World!');
    });
  });
});
