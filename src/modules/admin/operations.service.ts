import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ValidatedEnvironment } from '../../config/env.validation.js';
import {
  STORAGE_ADAPTER,
  type StorageAdapter,
} from '../../infrastructure/storage/storage-adapter.js';
import { FileDownloadService } from '../files/file-download.service.js';
import { FilesService } from '../files/files.service.js';
import { RedisService } from '../../infrastructure/redis/redis.service.js';
import { AdminRepository } from './admin.repository.js';
import {
  THUMBNAIL_WORKER_HEARTBEAT_KEY,
  isFreshHeartbeat,
} from '../files/thumbnail-worker-heartbeat.js';

@Injectable()
export class OperationsService {
  constructor(
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
    private readonly uploads: FilesService,
    private readonly downloads: FileDownloadService,
    private readonly config: ConfigService<ValidatedEnvironment, true>,
    private readonly redis: RedisService,
    private readonly repository: AdminRepository,
  ) {}

  async snapshot() {
    const [diskFreeBytes, temporary, thumbnailCounts] = await Promise.all([
      this.storage.freeBytes(),
      this.storage.temporaryUsage(),
      this.repository.thumbnailCounts(new Date(Date.now() - 5 * 60_000)),
    ]);
    let thumbnailWorker: 'up' | 'down' | 'unknown' = 'unknown';
    try {
      const raw = await this.redis.get(THUMBNAIL_WORKER_HEARTBEAT_KEY);
      thumbnailWorker = isFreshHeartbeat(raw, Date.now()) ? 'up' : 'down';
    } catch {
      thumbnailWorker = 'unknown';
    }
    return {
      thumbnailWorker,
      thumbnailPendingOverFiveMinutes: thumbnailCounts.pendingOverFiveMinutes,
      thumbnailFailed: thumbnailCounts.failed,
      diskFreeBytes: diskFreeBytes.toString(),
      minDiskFreeBytes: String(this.config.getOrThrow('minDiskFreeBytes')),
      temporaryBytes: temporary.bytes.toString(),
      temporaryFiles: temporary.files,
      temporaryTruncated: temporary.truncated,
      activeUploads: this.uploads.getActiveUploads(),
      activeDownloads: this.downloads.getActiveDownloads(),
      processRssBytes: String(process.memoryUsage().rss),
      processUptimeSeconds: Math.floor(process.uptime()),
    };
  }
}
