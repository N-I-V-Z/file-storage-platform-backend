import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { createClient } from 'redis';
import type { ValidatedEnvironment } from '../../config/env.validation.js';

export const THUMBNAIL_QUEUE = 'file-thumbnails';

@Injectable()
export class ThumbnailQueueService implements OnModuleDestroy {
  readonly queue: Queue<{ fileId: string }>;
  private readonly client;

  constructor(config: ConfigService<ValidatedEnvironment, true>) {
    this.client = createClient({
      url: config.getOrThrow('redisUrl'),
      socket: { connectTimeout: 2000 },
    });
    this.client.on('error', () => {
      // A later reconciliation pass retries jobs after Redis returns.
    });
    this.queue = new Queue(THUMBNAIL_QUEUE, {
      connection: this.client,
    });
    this.queue.on('error', () => {
      // The periodic reconciler retries jobs after a Redis outage.
    });
  }

  async enqueue(fileId: string): Promise<void> {
    await this.queue.add(
      'generate',
      { fileId },
      {
        jobId: fileId,
        attempts: 3,
        backoff: { type: 'exponential', delay: 10_000 },
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
    if (this.client.isOpen) await this.client.close();
  }
}
