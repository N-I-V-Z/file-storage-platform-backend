import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { validateEnvironment } from './config/env.validation.js';
import { DatabaseModule } from './infrastructure/database/database.module.js';
import { WebhookDeliveryService } from './modules/webhooks/webhook-delivery.service.js';
import { WebhookHttpSender } from './modules/webhooks/webhook-http-sender.js';
import { WebhookWorkerService } from './modules/webhooks/webhook-worker.service.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnvironment }),
    DatabaseModule,
  ],
  providers: [WebhookHttpSender, WebhookDeliveryService, WebhookWorkerService],
})
export class WebhookWorkerModule {}
