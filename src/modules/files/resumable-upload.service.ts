import {
  BadRequestException,
  ConflictException,
  GoneException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import type { Request } from 'express';
import type { ValidatedEnvironment } from '../../config/env.validation.js';
import { FoldersService } from '../folders/folders.service.js';
import { QuotasRepository } from '../quotas/quotas.repository.js';
import { supportsMimeType } from './file-signatures.js';
import type { CreateUploadSessionDto } from './dto/create-upload-session.dto.js';
import {
  STORAGE_ADAPTER,
  type StorageAdapter,
} from '../../infrastructure/storage/storage-adapter.js';
import { UploadCapacityService } from './upload-capacity.service.js';
import { UploadFinalizeQueueService } from './upload-finalize-queue.service.js';
import type { ReadyFile } from './interfaces/ready-file.js';
import { UploadSessionLockService } from './upload-session-lock.service.js';
import {
  ResumableUploadRepository,
  type UploadActor,
} from './resumable-upload.repository.js';

export const UPLOAD_PART_SIZE = 4_194_304;

@Injectable()
export class ResumableUploadService {
  constructor(
    private readonly repository: ResumableUploadRepository,
    private readonly config: ConfigService<ValidatedEnvironment, true>,
    private readonly folders: FoldersService,
    private readonly capacity: UploadCapacityService,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
    private readonly finalizer: UploadFinalizeQueueService,
    private readonly quotas: QuotasRepository,
    private readonly sessionLocks: UploadSessionLockService,
  ) {}

  async create(
    projectId: string,
    actor: UploadActor,
    input: CreateUploadSessionDto,
  ) {
    if (input.sizeBytes > this.config.getOrThrow('maxResumableUploadBytes')) {
      throw new PayloadTooLargeException(
        'Upload exceeds resumable file size limit',
      );
    }
    if (
      !input.originalName ||
      input.originalName === '.' ||
      input.originalName === '..' ||
      /[\\/]/.test(input.originalName) ||
      Array.from(input.originalName).some((character) => {
        const code = character.charCodeAt(0);
        return code < 32 || code === 127;
      })
    ) {
      throw new BadRequestException('Invalid filename');
    }
    if (!supportsMimeType(input.contentType)) {
      throw new BadRequestException('Unsupported MIME type');
    }
    const folderId = input.folderName
      ? await this.folders.requireProjectFolderByName(
          projectId,
          input.folderName,
        )
      : null;
    const session = await this.repository.create({
      projectId,
      actor,
      folderId,
      originalName: input.originalName,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
    });
    return {
      ...this.view(session),
      originalName: input.originalName,
      contentType: input.contentType,
    };
  }

  async complete(
    projectId: string,
    id: string,
    actor: UploadActor,
    expectedSha256?: string,
  ): Promise<{ state: 'processing'; id: string } | ReadyFile> {
    await this.get(projectId, id, actor);
    const session = await this.repository.find(projectId, id);
    if (!session) throw new NotFoundException('Upload session not found');
    if (session.status === 'READY') {
      const file = await this.repository.findFileMetadata(session.fileId);
      if (
        !file ||
        file.status !== 'READY' ||
        file.sizeBytes === null ||
        !file.sha256
      )
        throw new ConflictException('Ready file is unavailable');
      return this.readyFile(file);
    }
    if (session.status === 'PROCESSING' || session.status === 'VERIFIED')
      return { id, state: 'processing' };
    if (session.status !== 'UPLOADING')
      throw new ConflictException('Upload session cannot be completed');
    if (session.offsetBytes !== session.sizeBytes)
      throw new ConflictException('Upload is incomplete');
    if (!(await this.finalizer.isWorkerAlive()))
      throw new ServiceUnavailableException('Upload finalizer is unavailable');
    if (!(await this.repository.beginProcessing(id, expectedSha256)))
      throw new ConflictException('Upload session changed');
    try {
      await this.finalizer.enqueue(id);
    } catch {
      throw new ServiceUnavailableException(
        'Upload finalizer queue is unavailable',
      );
    }
    return { id, state: 'processing' };
  }

  async get(projectId: string, id: string, actor: UploadActor) {
    const session = await this.repository.find(projectId, id);
    if (
      !session ||
      (actor.actorType === 'API_KEY' &&
        (session.actorType !== 'API_KEY' || session.actorId !== actor.actorId))
    ) {
      throw new NotFoundException('Upload session not found');
    }
    if (
      session.status === 'EXPIRED' ||
      (session.status === 'UPLOADING' && session.expiresAt <= new Date())
    ) {
      throw new GoneException({
        code: 'UPLOAD_SESSION_EXPIRED',
        message: 'Upload session expired',
      });
    }
    const metadata = await this.repository.findFileMetadata(session.fileId);
    const view = {
      ...this.view(session),
      ...(metadata
        ? {
            originalName: metadata.originalName,
            contentType: metadata.contentType,
          }
        : {}),
    };
    if (session.status === 'READY' && metadata) {
      if (
        metadata.status === 'READY' &&
        metadata.sizeBytes !== null &&
        metadata.sha256
      ) {
        return { ...view, file: this.readyFile(metadata) };
      }
    }
    return view;
  }

  async cancel(
    projectId: string,
    id: string,
    actor: UploadActor,
  ): Promise<void> {
    const locked = await this.sessionLocks.tryRun(id, () =>
      this.cancelLocked(projectId, id, actor),
    );
    if (!locked.acquired)
      throw new ConflictException('Another upload operation is active');
  }

  private async cancelLocked(
    projectId: string,
    id: string,
    actor: UploadActor,
  ): Promise<void> {
    await this.get(projectId, id, actor);
    const session = await this.repository.find(projectId, id);
    if (!session) throw new NotFoundException('Upload session not found');
    if (session.status === 'CANCELLED') return;
    if (session.status !== 'UPLOADING') {
      throw new ConflictException('Upload session cannot be cancelled');
    }
    const changed = await this.repository.markCancelled(id);
    if (changed.count !== 1)
      throw new ConflictException('Upload session changed');
    const file = await this.repository.findFileMetadata(session.fileId);
    if (!file) return;
    await this.quotas.markAbandoned(file.id);
    try {
      await this.storage.remove(file.storageKey);
      await this.quotas.releaseAbandoned(file.id);
    } catch {
      // The upload reconciler retries ABANDONED files after storage recovers.
    }
  }

  async putPart(
    projectId: string,
    id: string,
    number: number,
    actor: UploadActor,
    request: Request,
  ): Promise<number> {
    const locked = await this.sessionLocks.tryRun(id, () =>
      this.putPartLocked(projectId, id, number, actor, request),
    );
    if (!locked.acquired) throw new ConflictException('Another part is active');
    return locked.result;
  }

  private async putPartLocked(
    projectId: string,
    id: string,
    number: number,
    actor: UploadActor,
    request: Request,
  ): Promise<number> {
    await this.get(projectId, id, actor);
    if (!Number.isInteger(number) || number < 0 || number >= 128)
      throw new BadRequestException('Invalid part number');
    const session = await this.repository.find(projectId, id);
    if (!session || session.status !== 'UPLOADING')
      throw new ConflictException('Upload session is not accepting parts');
    const offset = Number(session.offsetBytes);
    const expectedNumber = Math.floor(offset / UPLOAD_PART_SIZE);
    const expectedLength =
      number === expectedNumber
        ? Math.min(UPLOAD_PART_SIZE, Number(session.sizeBytes) - offset)
        : session.parts.find((part) => part.number === number)?.sizeBytes;
    if (
      number > expectedNumber ||
      expectedLength === undefined ||
      expectedLength <= 0
    ) {
      await this.drainRejectedPart(request);
      throw new ConflictException('Part is out of order');
    }
    if (request.headers['content-type'] !== 'application/octet-stream')
      throw new BadRequestException('Expected application/octet-stream');
    const length = request.headers['content-length'];
    if (
      typeof length !== 'string' ||
      !/^\d+$/.test(length) ||
      Number(length) !== expectedLength ||
      request.headers['transfer-encoding']
    ) {
      throw new BadRequestException('Exact Content-Length required');
    }
    const digest = request.headers['x-content-sha256'];
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      await this.drainRejectedPart(request);
      throw new BadRequestException('Invalid X-Content-SHA256');
    }
    const release = this.capacity.acquire();
    const abort = new AbortController();
    const onAbort = () => abort.abort();
    request.once('aborted', onAbort);
    const timer = setTimeout(
      () => abort.abort(),
      this.config.getOrThrow('uploadTimeoutMs'),
    );
    timer.unref();
    try {
      if (number < expectedNumber) {
        const hash = createHash('sha256');
        let size = 0;
        for await (const chunk of request) {
          if (abort.signal.aborted)
            throw new ConflictException('Upload interrupted');
          const bytes = Buffer.from(chunk);
          size += bytes.length;
          if (size > expectedLength)
            throw new BadRequestException('Part length mismatch');
          hash.update(bytes);
        }
        const recorded = session.parts.find((part) => part.number === number);
        if (
          size !== expectedLength ||
          hash.digest('hex') !== digest ||
          recorded?.sha256 !== digest
        )
          throw new ConflictException('Part checksum differs');
        return offset;
      }
      if (
        (await this.storage.freeBytes()) <
        BigInt(this.config.getOrThrow('minDiskFreeBytes') + expectedLength)
      ) {
        throw new HttpException('Insufficient disk space', 507);
      }
      const file = await this.repository.findFile(session.fileId);
      if (!file) throw new ConflictException('Upload reservation is missing');
      const result = await this.storage.writeTemporaryPart(
        file.storageKey,
        offset,
        request,
        abort.signal,
      );
      if (result.bytesWritten !== expectedLength || result.sha256 !== digest)
        throw new BadRequestException('Part length or checksum mismatch');
      if (
        !(await this.repository.acknowledgePart(
          id,
          number,
          offset,
          result.bytesWritten,
          result.sha256,
        ))
      ) {
        throw new ConflictException('Upload offset changed');
      }
      return offset + result.bytesWritten;
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOSPC'
      ) {
        throw new HttpException('Insufficient disk space', 507);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      request.off('aborted', onAbort);
      release();
    }
  }

  private async drainRejectedPart(request: Request): Promise<void> {
    let received = 0;
    for await (const chunk of request) {
      received += Buffer.byteLength(chunk);
      if (received > UPLOAD_PART_SIZE) {
        request.destroy();
        break;
      }
    }
  }

  private view(
    session: NonNullable<
      Awaited<ReturnType<ResumableUploadRepository['find']>>
    >,
  ) {
    return {
      id: session.id,
      fileId: session.fileId,
      state:
        session.status.toLowerCase() === 'verified'
          ? 'processing'
          : session.status.toLowerCase(),
      sizeBytes: Number(session.sizeBytes),
      offsetBytes: Number(session.offsetBytes),
      partSizeBytes: UPLOAD_PART_SIZE,
      expiresAt: session.expiresAt,
      parts: session.parts.map((part) => ({
        number: part.number,
        sizeBytes: part.sizeBytes,
        sha256: part.sha256,
      })),
      failureCode: session.failureCode ?? undefined,
    };
  }

  private readyFile(
    file: NonNullable<
      Awaited<ReturnType<ResumableUploadRepository['findFileMetadata']>>
    >,
  ): ReadyFile {
    return {
      id: file.id,
      projectId: file.projectId,
      folderId: file.folderId,
      originalName: file.originalName,
      contentType: file.contentType,
      sizeBytes: Number(file.sizeBytes),
      sha256: file.sha256!,
      status: 'ready',
      createdAt: file.createdAt,
    };
  }
}
