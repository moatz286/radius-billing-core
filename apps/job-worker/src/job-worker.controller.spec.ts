import { Test, TestingModule } from '@nestjs/testing';
import { JobWorkerController } from './job-worker.controller.js';
import { JobWorkerService } from './job-worker.service.js';

describe('JobWorkerController', () => {
  let jobWorkerController: JobWorkerController;

  beforeEach(async () => {
    const app: TestingModule = await Test.createTestingModule({
      controllers: [JobWorkerController],
      providers: [JobWorkerService],
    }).compile();

    jobWorkerController = app.get<JobWorkerController>(JobWorkerController);
  });

  describe('root', () => {
    it('should return "Hello World!"', () => {
      expect(jobWorkerController.getHello()).toBe('Hello World!');
    });
  });
});
