import { NestFactory } from '@nestjs/core';
import { WebhookWorkerModule } from './webhook-worker.module.js';

const app = await NestFactory.createApplicationContext(WebhookWorkerModule);
app.enableShutdownHooks();
