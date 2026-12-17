import { writeFile } from 'node:fs/promises';
import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { WebhookDeliveryService } from './webhook-delivery.service.js';

export const WEBHOOK_HEARTBEAT = '/tmp/fsp-webhook-worker-heartbeat';

@Injectable()
export class WebhookWorkerService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(WebhookWorkerService.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;

  constructor(private readonly delivery: WebhookDeliveryService) {}

  async onApplicationBootstrap() {
    await this.tick();
    this.timer = setInterval(
      () =>
        void this.tick().catch(() =>
          this.logger.warn('Webhook worker poll failed'),
        ),
      5000,
    );
    this.timer.unref();
  }

  async onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }

  private tick(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.poll().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async poll() {
    for (let count = 0; count < 20; count++) {
      if (!(await this.delivery.runOnce())) break;
    }
    await writeFile(WEBHOOK_HEARTBEAT, String(Date.now()), { mode: 0o600 });
  }
}
