import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { validateEnvironment } from './config/env.validation.js';
import { ThumbnailModule } from './modules/files/thumbnail.module.js';
import { ThumbnailWorkerService } from './modules/files/thumbnail-worker.service.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnvironment }),
    ThumbnailModule,
  ],
  providers: [ThumbnailWorkerService],
})
export class ThumbnailWorkerModule {}
