import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Worker, createNodeRedisClient } from 'bullmq';
import { createClient } from 'redis';
import type { ValidatedEnvironment } from '../../config/env.validation.js';
import { THUMBNAIL_QUEUE } from './thumbnail-queue.service.js';
import { ThumbnailService } from './thumbnail.service.js';
import { publishThumbnailHeartbeat } from './thumbnail-worker-heartbeat.js';

@Injectable()
export class ThumbnailWorkerService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(ThumbnailWorkerService.name);
  private worker?: Worker<{ fileId: string }>;
  private readonly client;
  private timer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private running = false;

  constructor(
    config: ConfigService<ValidatedEnvironment, true>,
    private readonly thumbnails: ThumbnailService,
  ) {
    this.client = createClient({ url: config.getOrThrow('redisUrl') });
    this.client.on('error', (error) => this.logger.error(error.message));
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.client.connect();
    this.worker = new Worker(
      THUMBNAIL_QUEUE,
      async (job) => this.thumbnails.process(job.data.fileId),
      {
        connection: createNodeRedisClient(this.client),
        concurrency: 1,
      },
    );
    this.worker.on('error', (error) => this.logger.error(error.message));
    this.worker.on('failed', (job, error) => {
      this.logger.warn(
        `Thumbnail job ${job?.data.fileId ?? 'unknown'} failed on attempt ${job?.attemptsMade ?? 0}/${job?.opts.attempts ?? 1}: ${error.message}`,
      );
      if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
        void this.thumbnails
          .markFailed(job.data.fileId)
          .catch(() =>
            this.logger.error(
              `Could not mark thumbnail failure ${job.data.fileId}`,
            ),
          );
      }
    });
    await this.worker.waitUntilReady();
    await this.heartbeat();
    this.heartbeatTimer = setInterval(() => void this.heartbeat(), 15_000);
    this.heartbeatTimer.unref();
    await this.runReconciliation();
    this.timer = setInterval(() => void this.runReconciliation(), 60_000);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    await this.worker?.close();
    if (this.client.isOpen) await this.client.close();
  }

  private async heartbeat(): Promise<void> {
    if (!this.worker) return;
    try {
      await publishThumbnailHeartbeat(this.client, this.worker, Date.now());
    } catch {
      this.logger.warn('Thumbnail worker heartbeat failed');
    }
  }

  private async runReconciliation(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.thumbnails.reconcile();
    } catch {
      this.logger.error('Thumbnail reconciliation failed');
    } finally {
      this.running = false;
    }
  }
}
