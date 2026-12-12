import {
  Injectable,
  Inject,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import {
  STORAGE_ADAPTER,
  type StorageAdapter,
} from '../../infrastructure/storage/storage-adapter.js';
import { QuotasRepository } from '../quotas/quotas.repository.js';
import { ResumableUploadRepository } from './resumable-upload.repository.js';
import { UploadSessionLockService } from './upload-session-lock.service.js';

@Injectable()
export class UploadReconciler
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(UploadReconciler.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly quotas: QuotasRepository,
    private readonly sessions: ResumableUploadRepository,
    private readonly sessionLocks: UploadSessionLockService,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.run();
    this.timer = setInterval(() => {
      void this.run().catch(() =>
        this.logger.error('Upload reconciliation query failed'),
      );
    }, 10 * 60_000);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = new Date();
      for (const session of await this.sessions.listExpired(now)) {
        try {
          await this.sessionLocks.tryRun(session.id, async () => {
            const file = await this.sessions.findFileMetadata(session.fileId);
            if (file?.status === 'READY') {
              await this.sessions.markReady(session.id);
              return;
            }
            const changed =
              session.status === 'UPLOADING'
                ? await this.sessions.expireUploading(session.id, now)
                : await this.sessions.failTimedOutProcessing(session.id, now);
            if (changed.count !== 1 || !file) return;
            await this.quotas.markAbandoned(file.id);
            await this.storage.remove(file.storageKey);
            await this.quotas.releaseAbandoned(file.id);
          });
        } catch {
          this.logger.error(`Could not expire upload session ${session.id}`);
        }
      }
      const stale = await this.quotas.listStale();
      for (const file of stale) {
        try {
          const session = await this.sessions.findByFileId(file.id);
          const cleanup = async () => {
            if (
              session?.status === 'UPLOADING' ||
              session?.status === 'PROCESSING' ||
              session?.status === 'VERIFIED'
            )
              return;
            if (
              file.status === 'UPLOADING' &&
              !(await this.quotas.markAbandoned(file.id))
            )
              return;
            await this.storage.remove(file.storageKey);
            await this.quotas.releaseAbandoned(file.id);
          };
          if (session) await this.sessionLocks.tryRun(session.id, cleanup);
          else await cleanup();
        } catch {
          this.logger.error(`Could not reconcile upload ${file.id}`);
        }
      }
      const tombstoneBefore = new Date(Date.now() - 24 * 60 * 60_000);
      for (const session of await this.sessions.listOldTombstones(
        tombstoneBefore,
      )) {
        if (!(await this.sessions.findFileMetadata(session.fileId)))
          await this.sessions.removeTombstone(session.id);
      }
    } finally {
      this.running = false;
    }
  }
}
