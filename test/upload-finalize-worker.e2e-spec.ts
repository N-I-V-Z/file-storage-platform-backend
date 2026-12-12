import { NestFactory } from '@nestjs/core';
import { UploadFinalizeWorkerModule } from '../src/upload-finalize-worker.module.js';
import { UploadFinalizeWorkerService } from '../src/modules/files/upload-finalize-worker.service.js';
import { UploadFinalizeQueueService } from '../src/modules/files/upload-finalize-queue.service.js';

describe('upload finalizer worker module', () => {
  it('boots the dedicated worker and publishes a healthy heartbeat', async () => {
    const app = await NestFactory.createApplicationContext(
      UploadFinalizeWorkerModule,
      { logger: false },
    );
    try {
      expect(app.get(UploadFinalizeWorkerService)).toBeDefined();
      expect(await app.get(UploadFinalizeQueueService).isWorkerAlive()).toBe(
        true,
      );
    } finally {
      await app.close();
    }
  }, 30_000);
});
