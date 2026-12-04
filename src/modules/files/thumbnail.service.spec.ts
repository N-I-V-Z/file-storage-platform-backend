import { vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { ValidatedEnvironment } from '../../config/env.validation.js';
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
});
