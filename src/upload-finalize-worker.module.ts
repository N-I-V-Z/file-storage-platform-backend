import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { validateEnvironment } from './config/env.validation.js';
import { FilesModule } from './modules/files/files.module.js';
import { UploadFinalizeWorkerService } from './modules/files/upload-finalize-worker.service.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnvironment }),
    FilesModule,
  ],
  providers: [UploadFinalizeWorkerService],
})
export class UploadFinalizeWorkerModule {}
