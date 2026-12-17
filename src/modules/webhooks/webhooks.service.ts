import { randomBytes } from 'node:crypto';
import {
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ValidatedEnvironment } from '../../config/env.validation.js';
import type { CreateWebhookDto } from './dto/create-webhook.dto.js';
import { encryptWebhookSecret } from './webhook-secret.js';
import { parseWebhookUrl } from './webhook-url.js';
import { WebhooksRepository } from './webhooks.repository.js';

@Injectable()
export class WebhooksService {
  constructor(
    private readonly repository: WebhooksRepository,
    private readonly config: ConfigService<ValidatedEnvironment, true>,
  ) {}

  async configure(ownerId: string, projectId: string, input: CreateWebhookDto) {
    const url = parseWebhookUrl(input.url);
    const key = this.config.getOrThrow('webhookEncryptionKey');
    if (!key)
      throw new ServiceUnavailableException(
        'Webhook encryption is not configured',
      );
    const secret = `whsec_${randomBytes(32).toString('base64url')}`;
    const endpoint = await this.repository.configure(
      ownerId,
      projectId,
      url,
      input.events,
      encryptWebhookSecret(secret, key),
    );
    if (!endpoint) throw new NotFoundException('Project not found');
    return { ...endpoint, secret };
  }

  async get(ownerId: string, projectId: string) {
    const endpoint = await this.repository.findOwned(ownerId, projectId);
    if (endpoint === undefined)
      throw new NotFoundException('Project not found');
    return endpoint;
  }

  async revoke(ownerId: string, projectId: string) {
    const result = await this.repository.revoke(ownerId, projectId);
    if (result === null) throw new NotFoundException('Project not found');
    if (!result) throw new NotFoundException('Webhook not found');
  }

  async deliveries(ownerId: string, projectId: string) {
    const result = await this.repository.listDeliveries(ownerId, projectId);
    if (!result) throw new NotFoundException('Project not found');
    return result;
  }
}
