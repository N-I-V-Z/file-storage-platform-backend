import { Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { StorageModule } from '../../infrastructure/storage/storage.module.js';
import { DatabaseModule } from '../../infrastructure/database/database.module.js';
import { ApiKeysModule } from '../api-keys/api-keys.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { ProjectsModule } from '../projects/projects.module.js';
import { QuotasModule } from '../quotas/quotas.module.js';
import { FileUploadGuard } from './file-upload.guard.js';
import { FileDownloadGuard } from './file-download.guard.js';
import { FileDeleteGuard } from './file-delete.guard.js';
import { FileDownloadService } from './file-download.service.js';
import { FilesRepository } from './files.repository.js';
import { FilesController } from './files.controller.js';
import { FilesService } from './files.service.js';
import { UploadReconciler } from './upload-reconciler.js';
import { FileListService } from './file-list.service.js';
import { FoldersModule } from '../folders/folders.module.js';
import { FileTrashController } from './file-trash.controller.js';
import { FileTrashService } from './file-trash.service.js';
import { FileTrashReconciler } from './file-trash-reconciler.js';
import { ScannerModule } from '../../infrastructure/scanner/scanner.module.js';
import { ThumbnailModule } from './thumbnail.module.js';
import { ResumableUploadController } from './resumable-upload.controller.js';
import { ResumableUploadRepository } from './resumable-upload.repository.js';
import { ResumableUploadService } from './resumable-upload.service.js';
import { UploadCapacityService } from './upload-capacity.service.js';
import { UploadFinalizeQueueService } from './upload-finalize-queue.service.js';
import { UploadFinalizeProcessor } from './upload-finalize-processor.service.js';
import { UploadSessionLockService } from './upload-session-lock.service.js';

@Module({
  imports: [
    AuthModule,
    ApiKeysModule,
    ProjectsModule,
    FoldersModule,
    QuotasModule,
    StorageModule,
    ScannerModule,
    DatabaseModule,
    ThumbnailModule,
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 20 }]),
  ],
  controllers: [
    FilesController,
    FileTrashController,
    ResumableUploadController,
  ],
  providers: [
    FilesService,
    FileListService,
    FileUploadGuard,
    FileDownloadGuard,
    FileDeleteGuard,
    FileDownloadService,
    FilesRepository,
    FileTrashService,
    FileTrashReconciler,
    UploadReconciler,
    ResumableUploadRepository,
    ResumableUploadService,
    UploadCapacityService,
    UploadFinalizeQueueService,
    UploadFinalizeProcessor,
    UploadSessionLockService,
  ],
  exports: [
    FilesService,
    FileDownloadService,
    UploadFinalizeProcessor,
    ResumableUploadRepository,
    UploadFinalizeQueueService,
    UploadSessionLockService,
  ],
})
export class FilesModule {}
