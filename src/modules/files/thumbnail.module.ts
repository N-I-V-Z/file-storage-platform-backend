import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../infrastructure/database/database.module.js';
import { StorageModule } from '../../infrastructure/storage/storage.module.js';
import { ThumbnailQueueService } from './thumbnail-queue.service.js';
import { ThumbnailService } from './thumbnail.service.js';

@Module({
  imports: [DatabaseModule, StorageModule],
  providers: [ThumbnailQueueService, ThumbnailService],
  exports: [ThumbnailQueueService, ThumbnailService],
})
export class ThumbnailModule {}
