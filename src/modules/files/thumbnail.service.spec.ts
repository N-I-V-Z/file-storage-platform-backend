import { vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import type { ValidatedEnvironment } from '../../config/env.validation.js';
import { PublicServiceUnavailableException } from '../../config/public-service-unavailable.exception.js';
import type { PrismaService } from '../../infrastructure/database/prisma.service.js';
import type { StorageAdapter } from '../../infrastructure/storage/storage-adapter.js';
import { ThumbnailQueueService } from './thumbnail-queue.service.js';
import { ThumbnailService } from './thumbnail.service.js';

describe('ThumbnailService', () => {
  it('does not reset the pending timestamp when a client polls again', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const service = new ThumbnailService(
      { storedFile: { updateMany } } as unknown as PrismaService,
      {} as ConfigService<ValidatedEnvironment, true>,
      {} as StorageAdapter,
      { enqueue } as unknown as ThumbnailQueueService,
    );

    await service.schedule('file-id');

    expect(updateMany).toHaveBeenCalled();
    expect(
      updateMany.mock.calls.some(([query]) =>
        query.where.thumbnailStatus?.in?.includes('PENDING'),
      ),
    ).toBe(false);
    expect(enqueue).toHaveBeenCalledWith('file-id');
  });

  it('reports an overdue job as temporarily unavailable instead of returning 202 forever', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const storedFile = {
      findFirst: vi.fn().mockResolvedValue({
        id: 'file-id',
        storageKey: 'storage-id',
        contentType: 'image/webp',
        thumbnailStatus: 'PENDING',
        thumbnailSha256: null,
        thumbnailSizeBytes: null,
        thumbnailUpdatedAt: new Date(Date.now() - 6 * 60_000),
        createdAt: new Date(Date.now() - 10 * 60_000),
      }),
      updateMany,
    };
    const service = new ThumbnailService(
      { storedFile } as unknown as PrismaService,
      {} as ConfigService<ValidatedEnvironment, true>,
      {} as StorageAdapter,
      { enqueue } as unknown as ThumbnailQueueService,
    );
    const setHeader = vi.fn();
    const response = { setHeader } as unknown as Response;

    await expect(
      service.send(
        { headers: {} } as Request,
        response,
        'project-id',
        'file-id',
      ),
    ).rejects.toBeInstanceOf(PublicServiceUnavailableException);
    expect(setHeader).toHaveBeenCalledWith('Retry-After', '30');
    expect(enqueue).toHaveBeenCalledWith('file-id');
  });
});
