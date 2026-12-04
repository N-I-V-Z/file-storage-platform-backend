import { createHash } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import sharp from 'sharp';
import type { ValidatedEnvironment } from '../../config/env.validation.js';
import { PublicServiceUnavailableException } from '../../config/public-service-unavailable.exception.js';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import {
  STORAGE_ADAPTER,
  type StorageAdapter,
} from '../../infrastructure/storage/storage-adapter.js';
import { matchesIfNoneMatch } from './http-etag.js';
import { ThumbnailQueueService } from './thumbnail-queue.service.js';

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const MAX_THUMBNAIL_BYTES = 1024 * 1024;
const PENDING_LIMIT_MS = 5 * 60_000;

@Injectable()
export class ThumbnailService {
  private readonly logger = new Logger(ThumbnailService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<ValidatedEnvironment, true>,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
    private readonly jobs: ThumbnailQueueService,
  ) {}

  async schedule(fileId: string): Promise<void> {
    await this.prisma.storedFile.updateMany({
      where: {
        id: fileId,
        status: 'READY',
        scannedAt: { not: null },
        contentType: { in: IMAGE_TYPES },
        thumbnailStatus: 'EVICTED',
      },
      data: { thumbnailStatus: 'PENDING', thumbnailUpdatedAt: new Date() },
    });
    await this.prisma.storedFile.updateMany({
      where: {
        id: fileId,
        status: 'READY',
        scannedAt: { not: null },
        contentType: { in: IMAGE_TYPES },
        thumbnailStatus: null,
      },
      data: { thumbnailStatus: 'PENDING', thumbnailUpdatedAt: new Date() },
    });
    void this.jobs
      .enqueue(fileId)
      .catch(() =>
        this.logger.warn(`Thumbnail job enqueue deferred for ${fileId}`),
      );
  }

  async send(
    request: Request,
    response: Response,
    projectId: string,
    fileId: string,
  ): Promise<void> {
    const file = await this.prisma.storedFile.findFirst({
      where: {
        id: fileId,
        projectId,
        status: 'READY',
        scannedAt: { not: null },
      },
      select: {
        id: true,
        storageKey: true,
        contentType: true,
        thumbnailStatus: true,
        thumbnailSha256: true,
        thumbnailSizeBytes: true,
        thumbnailUpdatedAt: true,
        createdAt: true,
      },
    });
    if (!file) throw new NotFoundException('File not found');
    if (!IMAGE_TYPES.includes(file.contentType)) {
      throw new UnsupportedMediaTypeException(
        'Thumbnail is not available for this file type',
      );
    }
    if (file.thumbnailStatus === 'FAILED') {
      throw new UnprocessableEntityException(
        'Thumbnail could not be generated',
      );
    }
    if (file.thumbnailStatus === 'READY') {
      let bytes: Buffer | null;
      try {
        bytes = await this.storage.readThumbnail(file.storageKey);
      } catch {
        throw new ServiceUnavailableException(
          'Thumbnail storage is unavailable',
        );
      }
      if (
        bytes &&
        bytes.length === file.thumbnailSizeBytes &&
        file.thumbnailSha256
      ) {
        const etag = `"${file.thumbnailSha256}"`;
        response.setHeader('ETag', etag);
        response.setHeader('Cache-Control', 'private, no-store');
        if (matchesIfNoneMatch(request.headers['if-none-match'], etag)) {
          response.status(304).end();
          return;
        }
        response.status(200);
        response.setHeader('Content-Type', 'image/webp');
        response.setHeader('Content-Length', bytes.length);
        response.setHeader(
          'Content-Disposition',
          'inline; filename="thumbnail.webp"',
        );
        response.end(bytes);
        return;
      }
      if (bytes) await this.storage.removeThumbnail(file.storageKey);
      await this.prisma.storedFile.updateMany({
        where: { id: fileId, status: 'READY', thumbnailStatus: 'READY' },
        data: {
          thumbnailStatus: 'EVICTED',
          thumbnailSha256: null,
          thumbnailSizeBytes: null,
        },
      });
    }
    await this.schedule(fileId);
    if (
      file.thumbnailStatus === 'PENDING' &&
      (file.thumbnailUpdatedAt ?? file.createdAt).getTime() <
        Date.now() - PENDING_LIMIT_MS
    ) {
      response.setHeader('Cache-Control', 'private, no-store');
      response.setHeader('Retry-After', '30');
      throw new PublicServiceUnavailableException(
        'THUMBNAIL_PROCESSING_DELAYED',
        'Thumbnail processing is delayed; retry later',
      );
    }
    response.status(202);
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('Retry-After', '2');
    response.end();
  }

  async process(fileId: string): Promise<void> {
    const file = await this.prisma.storedFile.findFirst({
      where: {
        id: fileId,
        status: 'READY',
        scannedAt: { not: null },
        thumbnailStatus: 'PENDING',
        contentType: { in: IMAGE_TYPES },
      },
      select: { id: true, storageKey: true, sizeBytes: true },
    });
    if (!file) return;
    if (!file.sizeBytes || file.sizeBytes > BigInt(MAX_SOURCE_BYTES)) {
      await this.markFailed(fileId, 'source-size-limit');
      return;
    }
    let bytes: Buffer;
    try {
      bytes = await sharp(this.storage.objectPath(file.storageKey), {
        limitInputPixels: 40_000_000,
        failOn: 'error',
        pages: 1,
      })
        .rotate()
        .resize(320, 320, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 78 })
        .timeout({ seconds: 30 })
        .toBuffer();
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        ['ENOENT', 'EACCES', 'EIO'].includes(String(error.code))
      ) {
        throw error;
      }
      await this.markFailed(fileId, 'image-decode-error');
      return;
    }
    if (bytes.length > MAX_THUMBNAIL_BYTES) {
      await this.markFailed(fileId, 'thumbnail-size-limit');
      return;
    }
    await this.ensureCapacity(bytes.length);
    await this.storage.writeThumbnail(file.storageKey, bytes);
    const changed = await this.prisma.storedFile.updateMany({
      where: { id: fileId, status: 'READY', thumbnailStatus: 'PENDING' },
      data: {
        thumbnailStatus: 'READY',
        thumbnailSha256: createHash('sha256').update(bytes).digest('hex'),
        thumbnailSizeBytes: bytes.length,
        thumbnailUpdatedAt: new Date(),
      },
    });
    if (!changed.count) await this.storage.removeThumbnail(file.storageKey);
  }

  async markFailed(
    fileId: string,
    reason = 'job-retries-exhausted',
  ): Promise<void> {
    const result = await this.prisma.storedFile.updateMany({
      where: { id: fileId, thumbnailStatus: 'PENDING' },
      data: { thumbnailStatus: 'FAILED', thumbnailUpdatedAt: new Date() },
    });
    if (result.count) this.logger.warn(`Thumbnail ${fileId} failed: ${reason}`);
  }

  async reconcile(): Promise<void> {
    const stale = new Date(Date.now() - 5 * 60_000);
    const files = await this.prisma.storedFile.findMany({
      where: {
        status: 'READY',
        scannedAt: { not: null },
        contentType: { in: IMAGE_TYPES },
        OR: [
          { thumbnailStatus: null },
          { thumbnailStatus: 'PENDING', thumbnailUpdatedAt: { lt: stale } },
        ],
      },
      select: { id: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 100,
    });
    for (const file of files) await this.schedule(file.id);
  }

  private async ensureCapacity(incoming: number): Promise<void> {
    const max = this.config.getOrThrow('thumbnailCacheMaxBytes');
    const minFree = BigInt(this.config.getOrThrow('minDiskFreeBytes'));
    const usage = await this.storage.thumbnailUsage();
    let used = usage.bytes;
    for (const entry of usage.entries) {
      if (
        used + incoming <= max &&
        (await this.storage.freeBytes()) >= minFree + BigInt(incoming)
      )
        break;
      await this.storage.removeThumbnail(entry.id);
      used -= entry.size;
      await this.prisma.storedFile.updateMany({
        where: { storageKey: entry.id, thumbnailStatus: 'READY' },
        data: {
          thumbnailStatus: 'EVICTED',
          thumbnailSha256: null,
          thumbnailSizeBytes: null,
        },
      });
    }
    if (
      used + incoming > max ||
      (await this.storage.freeBytes()) < minFree + BigInt(incoming)
    ) {
      throw new Error('Thumbnail cache capacity reached');
    }
  }
}
