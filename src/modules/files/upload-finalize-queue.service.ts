import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, createNodeRedisClient } from 'bullmq';
import { createClient } from 'redis';
import type { ValidatedEnvironment } from '../../config/env.validation.js';

export const UPLOAD_FINALIZE_QUEUE = 'upload-finalize';
export const UPLOAD_FINALIZE_HEARTBEAT = 'upload-finalize:heartbeat';

@Injectable()
export class UploadFinalizeQueueService implements OnModuleDestroy {
  readonly queue: Queue<{ sessionId: string }>;
  private readonly client;

  constructor(config: ConfigService<ValidatedEnvironment, true>) {
    this.client = createClient({
      url: config.getOrThrow('redisUrl'),
      socket: { connectTimeout: 2000 },
    });
    this.client.on('error', () => undefined);
    this.queue = new Queue(UPLOAD_FINALIZE_QUEUE, {
      connection: createNodeRedisClient(this.client),
    });
    this.queue.on('error', () => undefined);
  }

  async isWorkerAlive(): Promise<boolean> {
    try {
      if (!this.client.isOpen) await this.client.connect();
      return (await this.client.get(UPLOAD_FINALIZE_HEARTBEAT)) !== null;
    } catch {
      return false;
    }
  }

  async enqueue(sessionId: string): Promise<void> {
    await this.queue.add(
      'finalize',
      { sessionId },
      {
        jobId: sessionId,
        attempts: 5,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: true,
        removeOnFail: false,
      },
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
    if (this.client.isOpen) await this.client.close();
  }
}
