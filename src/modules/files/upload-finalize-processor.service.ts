import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  STORAGE_ADAPTER,
  type StorageAdapter,
} from '../../infrastructure/storage/storage-adapter.js';
import {
  MALWARE_SCANNER,
  type MalwareScanner,
} from '../../infrastructure/scanner/scanner-adapter.js';
import { QuotasRepository } from '../quotas/quotas.repository.js';
import { matchesSignature } from './file-signatures.js';
import { ResumableUploadRepository } from './resumable-upload.repository.js';
import { ThumbnailService } from './thumbnail.service.js';
import { UploadSessionLockService } from './upload-session-lock.service.js';
import { uploadFinalizeFailureCode } from './upload-finalize-failure.js';

@Injectable()
export class UploadFinalizeProcessor {
  private readonly logger = new Logger(UploadFinalizeProcessor.name);

  constructor(
    private readonly sessions: ResumableUploadRepository,
    private readonly quotas: QuotasRepository,
    private readonly thumbnails: ThumbnailService,
    private readonly sessionLocks: UploadSessionLockService,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
    @Inject(MALWARE_SCANNER) private readonly scanner: MalwareScanner,
  ) {}

  async process(sessionId: string): Promise<void> {
    await this.sessionLocks.run(sessionId, () => this.processLocked(sessionId));
  }

  private async processLocked(sessionId: string): Promise<void> {
    const startedAt = performance.now();
    const session = await this.sessions.findSession(sessionId);
    if (
      !session ||
      session.status === 'READY' ||
      session.status === 'FAILED' ||
      session.status === 'CANCELLED' ||
      session.status === 'EXPIRED'
    )
      return;
    if (session.status !== 'PROCESSING' && session.status !== 'VERIFIED')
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
    if (file.status !== 'UPLOADING') {
      await this.sessions.markFailed(sessionId, 'FILE_UNAVAILABLE');
      return;
    }
    if (
      session.processingDeadline &&
      session.processingDeadline <= new Date()
    ) {
      await this.fail(
        sessionId,
        file.id,
        file.storageKey,
        'PROCESSING_TIMEOUT',
      );
      return;
    }
    if (session.status === 'PROCESSING') {
      const digest = createHash('sha256');
      let size = 0;
      let prefix = Buffer.alloc(0);
      try {
        for await (const chunk of this.storage.openTemporary(file.storageKey)) {
          const bytes = Buffer.from(chunk);
          size += bytes.length;
          if (size > Number(session.sizeBytes)) {
            await this.fail(
              sessionId,
              file.id,
              file.storageKey,
              'SIZE_MISMATCH',
            );
            return;
          }
          digest.update(bytes);
          if (prefix.length < 16)
            prefix = Buffer.concat([
              prefix,
              bytes.subarray(0, 16 - prefix.length),
            ]);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          await this.fail(
            sessionId,
            file.id,
            file.storageKey,
            'TEMPORARY_FILE_MISSING',
          );
          return;
        }
        throw error;
      }
      if (size !== Number(session.sizeBytes)) {
        await this.fail(sessionId, file.id, file.storageKey, 'SIZE_MISMATCH');
        return;
      }
      const sha256 = digest.digest('hex');
      if (session.fullSha256 && sha256 !== session.fullSha256) {
        await this.fail(
          sessionId,
          file.id,
          file.storageKey,
          'CHECKSUM_MISMATCH',
        );
        return;
      }
      if (!matchesSignature(file.contentType, prefix)) {
        await this.fail(
          sessionId,
          file.id,
          file.storageKey,
          'INVALID_FILE_SIGNATURE',
        );
        return;
      }
      let verdict: 'clean' | 'infected';
      try {
        verdict = await this.scanner.scan(
          file.storageKey,
          new AbortController().signal,
        );
      } catch (error) {
        if (
          error instanceof Error &&
          uploadFinalizeFailureCode(error) === 'SCAN_SIZE_LIMIT_EXCEEDED'
        ) {
          await this.fail(
            sessionId,
            file.id,
            file.storageKey,
            'SCAN_SIZE_LIMIT_EXCEEDED',
          );
          return;
        }
        throw error;
      }
      if (verdict !== 'clean') {
        await this.fail(
          sessionId,
          file.id,
          file.storageKey,
          'MALWARE_DETECTED',
        );
        return;
      }
      const changed = await this.sessions.markVerified(sessionId, sha256);
      if (changed.count !== 1) return;
    }
    const beforePromote = await this.sessions.findSession(sessionId);
    if (beforePromote?.status !== 'VERIFIED') return;
    if (
      beforePromote.processingDeadline &&
      beforePromote.processingDeadline <= new Date()
    ) {
      await this.fail(
        sessionId,
        file.id,
        file.storageKey,
        'PROCESSING_TIMEOUT',
      );
      return;
    }
    try {
      await this.storage.promote(file.storageKey);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const object = await this.storage.openObject(file.storageKey);
      await object.close();
    }
    const verified = await this.sessions.findSession(sessionId);
    if (verified?.status !== 'VERIFIED' || !verified.fullSha256) {
      const current = await this.sessions.findFileMetadata(file.id);
      if (current?.status !== 'READY')
        await this.storage.remove(file.storageKey);
      return;
    }
    const ready = await this.quotas.finalize(
      file.id,
      session.sizeBytes,
      verified.fullSha256,
      new Date(),
      {
        actorType: session.actorType as 'USER' | 'API_KEY',
        actorId: session.actorId,
      },
    );
    if (!ready) {
      const current = await this.sessions.findFileMetadata(file.id);
      if (current?.status !== 'READY')
        throw new Error('Upload reservation could not be finalized');
    }
    await this.sessions.markReady(sessionId);
    if (file.contentType.startsWith('image/'))
      void this.thumbnails.schedule(file.id).catch(() => undefined);
    this.logger.log(
      JSON.stringify({
        event: 'upload_finalized',
        sessionId,
        durationMs: Math.round(performance.now() - startedAt),
      }),
    );
  }

  async fail(
    sessionId: string,
    fileId: string,
    storageKey: string,
    code: string,
  ): Promise<void> {
    const current = await this.sessions.findFileMetadata(fileId);
    if (current?.status === 'READY') {
      await this.sessions.markReady(sessionId);
      return;
    }
    const changed = await this.sessions.markFailed(sessionId, code);
    if (changed.count !== 1) return;
    if (!(await this.quotas.markAbandoned(fileId))) return;
    try {
      await this.storage.remove(storageKey);
      await this.quotas.releaseAbandoned(fileId);
    } catch {
      this.logger.warn(
        JSON.stringify({ event: 'upload_cleanup_deferred', sessionId, code }),
      );
    }
    this.logger.warn(
      JSON.stringify({ event: 'upload_failed', sessionId, code }),
    );
  }
}
