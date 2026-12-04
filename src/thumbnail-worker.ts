import { NestFactory } from '@nestjs/core';
import { ThumbnailWorkerModule } from './thumbnail-worker.module.js';

const app = await NestFactory.createApplicationContext(ThumbnailWorkerModule);
app.enableShutdownHooks();
