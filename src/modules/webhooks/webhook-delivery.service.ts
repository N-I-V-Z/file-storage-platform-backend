import { createHmac, randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ValidatedEnvironment } from '../../config/env.validation.js';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import { WebhookHttpSender } from './webhook-http-sender.js';
import { decryptWebhookSecret } from './webhook-secret.js';

const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];

@Injectable()
export class WebhookDeliveryService {
  private readonly logger = new Logger(WebhookDeliveryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<ValidatedEnvironment, true>,
    private readonly sender: WebhookHttpSender,
  ) {}

  async runOnce(): Promise<boolean> {
    const key = this.config.getOrThrow('webhookEncryptionKey');
    if (!key)
      throw new Error(
        'WEBHOOK_ENCRYPTION_KEY is required by the webhook worker',
      );
    const token = randomUUID();
    const claimed = await this.prisma.$queryRaw<Array<{ id: string }>>`
      UPDATE webhook_deliveries
      SET status = 'LEASED', attempts = attempts + 1,
          lease_until = NOW() + INTERVAL '30 seconds', lease_token = ${token}::uuid,
          updated_at = NOW()
      WHERE id = (
        SELECT id FROM webhook_deliveries
        WHERE (status = 'PENDING' AND next_attempt_at <= NOW())
           OR (status = 'LEASED' AND lease_until <= NOW())
        ORDER BY next_attempt_at, id
        FOR UPDATE SKIP LOCKED LIMIT 1
      )
      RETURNING id
    `;
    if (!claimed.length) return false;
    const event = await this.prisma.webhookDelivery.findUniqueOrThrow({
      where: { id: claimed[0].id },
      include: { endpoint: true },
    });
    if (
      event.endpoint.revokedAt ||
      event.endpoint.generation !== event.endpointGeneration
    ) {
      await this.prisma.webhookDelivery.updateMany({
        where: { id: event.id, leaseToken: token, status: 'LEASED' },
        data: { status: 'CANCELLED', leaseToken: null, leaseUntil: null },
      });
      return true;
    }
    const payload = {
      id: event.id,
      type: event.type,
      occurredAt: event.occurredAt.toISOString(),
      projectId: event.projectId,
      fileId: event.fileId,
      ...(event.uploadSessionId
        ? { uploadSessionId: event.uploadSessionId }
        : {}),
    };
    const body = JSON.stringify(payload);
    let status = 0;
    try {
      const secret = decryptWebhookSecret(event.endpoint.secretCiphertext, key);
      const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
      status = await this.sender.send(
        event.endpoint.url,
        body,
        signature,
        event.id,
      );
    } catch {
      // Destination, transport and key details must not enter logs or API responses.
    }
    if (status >= 200 && status < 300) {
      await this.prisma.webhookDelivery.updateMany({
        where: { id: event.id, leaseToken: token, status: 'LEASED' },
        data: {
          status: 'DELIVERED',
          deliveredAt: new Date(),
          lastHttpStatus: status,
          leaseToken: null,
          leaseUntil: null,
        },
      });
      return true;
    }
    const exhausted =
      event.attempts >= 5 ||
      Date.now() - event.occurredAt.getTime() >= 24 * 60 * 60_000;
    const delay =
      RETRY_DELAYS_MS[Math.min(event.attempts - 1, RETRY_DELAYS_MS.length - 1)];
    await this.prisma.webhookDelivery.updateMany({
      where: { id: event.id, leaseToken: token, status: 'LEASED' },
      data: {
        status: exhausted ? 'DEAD' : 'PENDING',
        nextAttemptAt: exhausted
          ? event.nextAttemptAt
          : new Date(Date.now() + delay),
        lastHttpStatus: status || null,
        leaseToken: null,
        leaseUntil: null,
      },
    });
    this.logger.warn(
      JSON.stringify({
        event: 'webhook_delivery_failed',
        eventId: event.id,
        attempts: event.attempts,
        status: status || null,
        dead: exhausted,
      }),
    );
    return true;
  }
}
