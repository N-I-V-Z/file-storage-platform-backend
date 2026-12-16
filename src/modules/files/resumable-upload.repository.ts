import { randomUUID } from 'node:crypto';
import {
  HttpException,
  Injectable,
  PayloadTooLargeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ValidatedEnvironment } from '../../config/env.validation.js';
import { PrismaService } from '../../infrastructure/database/prisma.service.js';
import {
  STORAGE_ADAPTER,
  type StorageAdapter,
} from '../../infrastructure/storage/storage-adapter.js';
import { Inject } from '@nestjs/common';
import type { Prisma } from '../../generated/prisma/client.js';
import { recordWebhookEvent } from '../webhooks/webhook-outbox.js';

export interface UploadActor {
  actorType: 'USER' | 'API_KEY';
  actorId: string;
}

export interface NewUploadSession {
  projectId: string;
  actor: UploadActor;
  folderId: string | null;
  originalName: string;
  contentType: string;
  sizeBytes: number;
}

@Injectable()
export class ResumableUploadRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<ValidatedEnvironment, true>,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
  ) {}

  create(input: NewUploadSession) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(20261211)`;
      const active: Prisma.UploadSessionWhereInput = {
        status: { in: ['UPLOADING', 'PROCESSING', 'VERIFIED'] },
      };
      const [projectSessions, globalSessions, outstanding] = await Promise.all([
        tx.uploadSession.count({
          where: { projectId: input.projectId, ...active },
        }),
        tx.uploadSession.count({ where: active }),
        tx.project.aggregate({ _sum: { reservedBytes: true } }),
      ]);
      if (projectSessions >= 8 || globalSessions >= 32) {
        throw new HttpException('Active upload session limit reached', 429);
      }
      const minimumFree = BigInt(this.config.getOrThrow('minDiskFreeBytes'));
      if (
        (await this.storage.freeBytes()) <
        minimumFree +
          (outstanding._sum.reservedBytes ?? 0n) +
          BigInt(input.sizeBytes)
      ) {
        throw new HttpException('Insufficient disk space', 507);
      }
      const changed = await tx.$queryRaw<Array<{ id: string }>>`
        UPDATE projects
        SET reserved_bytes = reserved_bytes + ${BigInt(input.sizeBytes)}
        WHERE id = ${input.projectId}::uuid
          AND quota_bytes - used_bytes - reserved_bytes >= ${BigInt(input.sizeBytes)}
        RETURNING id
      `;
      if (changed.length === 0)
        throw new PayloadTooLargeException('Project quota exceeded');
      const fileId = randomUUID();
      await tx.storedFile.create({
        data: {
          id: fileId,
          projectId: input.projectId,
          folderId: input.folderId,
          storageKey: randomUUID(),
          originalName: input.originalName,
          contentType: input.contentType,
          reservationBytes: BigInt(input.sizeBytes),
          expiresAt: new Date(Date.now() + 24 * 60 * 60_000 + 30 * 60_000),
        },
      });
      return tx.uploadSession.create({
        data: {
          projectId: input.projectId,
          fileId,
          actorType: input.actor.actorType,
          actorId: input.actor.actorId,
          sizeBytes: BigInt(input.sizeBytes),
          expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
        },
        include: { parts: true },
      });
    });
  }

  find(projectId: string, id: string) {
    return this.prisma.uploadSession.findFirst({
      where: { id, projectId },
      include: { parts: { orderBy: { number: 'asc' } } },
    });
  }

  async acknowledgePart(
    sessionId: string,
    number: number,
    offset: number,
    sizeBytes: number,
    sha256: string,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.uploadSession.updateMany({
        where: {
          id: sessionId,
          status: 'UPLOADING',
          offsetBytes: BigInt(offset),
        },
        data: { offsetBytes: BigInt(offset + sizeBytes) },
      });
      if (changed.count !== 1) return false;
      await tx.uploadPart.create({
        data: { sessionId, number, sizeBytes, sha256 },
      });
      return true;
    });
  }

  findFile(fileId: string) {
    return this.prisma.storedFile.findUnique({
      where: { id: fileId },
      select: { storageKey: true },
    });
  }

  findSession(id: string) {
    return this.prisma.uploadSession.findUnique({ where: { id } });
  }

  findByFileId(fileId: string) {
    return this.prisma.uploadSession.findUnique({ where: { fileId } });
  }

  findFileMetadata(fileId: string) {
    return this.prisma.storedFile.findUnique({ where: { id: fileId } });
  }

  async beginProcessing(id: string, expectedSha256?: string): Promise<boolean> {
    const deadline = new Date(Date.now() + 30 * 60_000);
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.uploadSession.updateMany({
        where: { id, status: 'UPLOADING', expiresAt: { gt: new Date() } },
        data: {
          status: 'PROCESSING',
          fullSha256: expectedSha256 ?? null,
          processingDeadline: deadline,
        },
      });
      if (changed.count === 0) return false;
      const session = await tx.uploadSession.findUniqueOrThrow({
        where: { id },
      });
      await tx.storedFile.update({
        where: { id: session.fileId },
        data: { expiresAt: deadline },
      });
      return true;
    });
  }

  markVerified(id: string, sha256: string) {
    return this.prisma.uploadSession.updateMany({
      where: { id, status: 'PROCESSING' },
      data: { status: 'VERIFIED', fullSha256: sha256 },
    });
  }

  markReady(id: string) {
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.uploadSession.updateMany({
        where: { id, status: { in: ['PROCESSING', 'VERIFIED'] } },
        data: { status: 'READY' },
      });
      if (changed.count === 1) {
        const session = await tx.uploadSession.findUniqueOrThrow({
          where: { id },
          select: { projectId: true, fileId: true },
        });
        await recordWebhookEvent(tx, {
          projectId: session.projectId,
          fileId: session.fileId,
          uploadSessionId: id,
          type: 'file.ready',
        });
      }
      return changed;
    });
  }

  markFailed(id: string, failureCode: string) {
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.uploadSession.updateMany({
        where: { id, status: { in: ['PROCESSING', 'VERIFIED'] } },
        data: { status: 'FAILED', failureCode },
      });
      if (changed.count === 1) {
        const session = await tx.uploadSession.findUniqueOrThrow({
          where: { id },
          select: { projectId: true, fileId: true },
        });
        await recordWebhookEvent(tx, {
          projectId: session.projectId,
          fileId: session.fileId,
          uploadSessionId: id,
          type: 'upload.failed',
        });
      }
      return changed;
    });
  }

  listProcessing(now: Date) {
    return this.prisma.uploadSession.findMany({
      where: {
        status: { in: ['PROCESSING', 'VERIFIED'] },
        processingDeadline: { gt: now },
      },
      select: { id: true },
      take: 100,
    });
  }

  markCancelled(id: string) {
    return this.prisma.uploadSession.updateMany({
      where: { id, status: 'UPLOADING' },
      data: { status: 'CANCELLED' },
    });
  }

  listExpired(now: Date) {
    return this.prisma.uploadSession.findMany({
      where: {
        OR: [
          { status: 'UPLOADING', expiresAt: { lte: now } },
          {
            status: { in: ['PROCESSING', 'VERIFIED'] },
            processingDeadline: { lte: now },
          },
        ],
      },
      take: 100,
    });
  }

  expireUploading(id: string, now: Date) {
    return this.prisma.uploadSession.updateMany({
      where: { id, status: 'UPLOADING', expiresAt: { lte: now } },
      data: { status: 'EXPIRED', failureCode: 'UPLOAD_SESSION_EXPIRED' },
    });
  }

  failTimedOutProcessing(id: string, now: Date) {
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.uploadSession.updateMany({
        where: {
          id,
          status: { in: ['PROCESSING', 'VERIFIED'] },
          processingDeadline: { lte: now },
        },
        data: { status: 'FAILED', failureCode: 'PROCESSING_TIMEOUT' },
      });
      if (changed.count === 1) {
        const session = await tx.uploadSession.findUniqueOrThrow({
          where: { id },
          select: { projectId: true, fileId: true },
        });
        await recordWebhookEvent(tx, {
          projectId: session.projectId,
          fileId: session.fileId,
          uploadSessionId: id,
          type: 'upload.failed',
        });
      }
      return changed;
    });
  }

  listOldTombstones(before: Date) {
    return this.prisma.uploadSession.findMany({
      where: {
        status: { in: ['CANCELLED', 'FAILED', 'EXPIRED'] },
        updatedAt: { lte: before },
      },
      select: { id: true, fileId: true },
      take: 100,
    });
  }

  removeTombstone(id: string) {
    return this.prisma.uploadSession.deleteMany({
      where: { id, status: { in: ['CANCELLED', 'FAILED', 'EXPIRED'] } },
    });
  }
}
