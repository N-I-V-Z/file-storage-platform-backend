import {
  BadRequestException,
  GoneException,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ValidatedEnvironment } from '../../config/env.validation.js';
import { FoldersService } from '../folders/folders.service.js';
import { supportsMimeType } from './file-signatures.js';
import type { CreateUploadSessionDto } from './dto/create-upload-session.dto.js';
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
    return this.view(session);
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
    if (session.status === 'UPLOADING' && session.expiresAt <= new Date()) {
      throw new GoneException({
        code: 'UPLOAD_SESSION_EXPIRED',
        message: 'Upload session expired',
      });
    }
    return this.view(session);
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
}
