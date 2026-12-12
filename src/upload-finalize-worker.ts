import { NestFactory } from '@nestjs/core';
import { UploadFinalizeWorkerModule } from './upload-finalize-worker.module.js';

const app = await NestFactory.createApplicationContext(
  UploadFinalizeWorkerModule,
);
app.enableShutdownHooks();
