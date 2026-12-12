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
import { ResumableUploadRepository } from './resumable-upload.repository.js';
import { UploadFinalizeProcessor } from './upload-finalize-processor.service.js';
import { uploadFinalizeFailureCode } from './upload-finalize-failure.js';
import { UploadSessionLockService } from './upload-session-lock.service.js';
import {
  UPLOAD_FINALIZE_HEARTBEAT,
  UPLOAD_FINALIZE_QUEUE,
  UploadFinalizeQueueService,
} from './upload-finalize-queue.service.js';

@Injectable()
export class UploadFinalizeWorkerService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(UploadFinalizeWorkerService.name);
  private readonly client;
  private worker?: Worker<{ sessionId: string }>;
  private heartbeatTimer?: NodeJS.Timeout;
  private reconcileTimer?: NodeJS.Timeout;

  constructor(
    config: ConfigService<ValidatedEnvironment, true>,
    private readonly processor: UploadFinalizeProcessor,
    private readonly sessions: ResumableUploadRepository,
    private readonly jobs: UploadFinalizeQueueService,
    private readonly sessionLocks: UploadSessionLockService,
  ) {
    this.client = createClient({ url: config.getOrThrow('redisUrl') });
    this.client.on('error', (error) => this.logger.error(error.message));
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.client.connect();
    this.worker = new Worker(
      UPLOAD_FINALIZE_QUEUE,
      async (job) => this.processor.process(job.data.sessionId),
      {
        connection: createNodeRedisClient(this.client),
        concurrency: 1,
      },
    );
    this.worker.on('error', (error) => this.logger.error(error.message));
    this.worker.on('failed', (job, error) => {
      const failureCode = uploadFinalizeFailureCode(error);
      this.logger.warn(
        JSON.stringify({
          event: 'upload_finalize_retry',
          sessionId: job?.data.sessionId,
          attemptsMade: job?.attemptsMade,
          outcome: error.name,
          failureCode,
        }),
      );
      if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
        void this.markExhausted(job.data.sessionId, failureCode);
      }
    });
    await this.worker.waitUntilReady();
    await this.heartbeat();
    await this.reconcile();
    this.heartbeatTimer = setInterval(() => void this.heartbeat(), 5000);
    this.heartbeatTimer.unref();
    this.reconcileTimer = setInterval(() => void this.reconcile(), 60_000);
    this.reconcileTimer.unref();
  }

  private async heartbeat(): Promise<void> {
    try {
      await this.client.set(UPLOAD_FINALIZE_HEARTBEAT, 'ready', { EX: 15 });
    } catch {
      this.logger.warn('Upload finalizer heartbeat failed');
    }
  }

  private async reconcile(): Promise<void> {
    try {
      for (const session of await this.sessions.listProcessing(new Date()))
        await this.jobs.enqueue(session.id);
    } catch {
      this.logger.warn('Upload finalizer reconciliation failed');
    }
  }

  private async markExhausted(
    sessionId: string,
    failureCode: string,
  ): Promise<void> {
    try {
      await this.sessionLocks.tryRun(sessionId, async () => {
        const session = await this.sessions.findSession(sessionId);
        if (!session || !['PROCESSING', 'VERIFIED'].includes(session.status))
          return;
        const file = await this.sessions.findFileMetadata(session.fileId);
        if (!file) {
          await this.sessions.markFailed(sessionId, 'FILE_MISSING');
          return;
        }
        if (file.status === 'READY') {
          await this.sessions.markReady(sessionId);
          return;
        }
        await this.processor.fail(
          sessionId,
          file.id,
          file.storageKey,
          failureCode,
        );
      });
    } catch {
      this.logger.error(
        `Could not mark exhausted upload finalizer ${sessionId}`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    await this.worker?.close();
    if (this.client.isOpen) {
      await this.client.del(UPLOAD_FINALIZE_HEARTBEAT);
      await this.client.close();
    }
  }
}
