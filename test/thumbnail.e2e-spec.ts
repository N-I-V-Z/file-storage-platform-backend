import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import sharp from 'sharp';
import { Worker } from 'bullmq';
import { createClient } from 'redis';
import { vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { configureHttp } from '../src/config/configure-http.js';
import { PrismaService } from '../src/infrastructure/database/prisma.service.js';
import { FilesystemStorage } from '../src/infrastructure/storage/filesystem-storage.js';
import { STORAGE_ADAPTER } from '../src/infrastructure/storage/storage-adapter.js';
import { ThumbnailService } from '../src/modules/files/thumbnail.service.js';
import {
  THUMBNAIL_QUEUE,
  ThumbnailQueueService,
} from '../src/modules/files/thumbnail-queue.service.js';

describe('private image thumbnails (e2e)', () => {
  let app: INestApplication;
  let root: string;
  let storage: FilesystemStorage;
  let projectId: string;
  let fileId: string;
  let storageKey: string;
  let auth: string;
  let reader: string;
  let writer: string;
  const email = `thumbnail-${randomUUID()}@example.com`;
  const path = () => `/api/v1/projects/${projectId}/files/${fileId}/thumbnail`;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'fsp-thumbnail-'));
    storage = new FilesystemStorage(root);
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(STORAGE_ADAPTER)
      .useValue(storage)
      .compile();
    app = module.createNestApplication();
    configureHttp(app, app.get(ConfigService));
    await app.init();
    await app.listen(0, '127.0.0.1');
    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({ email, password: 'long-test-password' })
      .expect(201);
    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: 'long-test-password' })
      .expect(200);
    auth = `Bearer ${login.body.data.accessToken as string}`;
    const project = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Authorization', auth)
      .send({ name: 'Thumbnails' })
      .expect(201);
    projectId = project.body.data.id as string;
    const keyPath = `/api/v1/projects/${projectId}/api-keys`;
    const readKey = await request(app.getHttpServer())
      .post(keyPath)
      .set('Authorization', auth)
      .send({ name: 'Reader', scopes: ['files:read'] })
      .expect(201);
    const writeKey = await request(app.getHttpServer())
      .post(keyPath)
      .set('Authorization', auth)
      .send({ name: 'Writer', scopes: ['files:write'] })
      .expect(201);
    reader = `ApiKey ${readKey.body.data.token as string}`;
    writer = `ApiKey ${writeKey.body.data.token as string}`;
    const bytes = await sharp({
      create: { width: 640, height: 480, channels: 3, background: '#2563eb' },
    })
      .png()
      .toBuffer();
    fileId = randomUUID();
    storageKey = randomUUID();
    await writeFile(join(root, 'temporary', storageKey), bytes);
    await storage.promote(storageKey);
    await app.get(PrismaService).storedFile.create({
      data: {
        id: fileId,
        projectId,
        storageKey,
        originalName: 'image.png',
        contentType: 'image/png',
        status: 'READY',
        scannedAt: new Date(),
        reservationBytes: BigInt(bytes.length),
        sizeBytes: BigInt(bytes.length),
        sha256: createHash('sha256').update(bytes).digest('hex'),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await app.get(PrismaService).project.update({
      where: { id: projectId },
      data: { usedBytes: { increment: BigInt(bytes.length) } },
    });
  });

  afterAll(async () => {
    if (app) {
      const prisma = app.get(PrismaService);
      await prisma.storedFile.deleteMany({ where: { projectId } });
      await prisma.user.deleteMany({ where: { email } });
      await app.close();
    }
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('authorizes, queues, serves WebP and supports conditional requests', async () => {
    await request(app.getHttpServer()).get(path()).expect(401);
    await request(app.getHttpServer())
      .get(path())
      .set('Authorization', writer)
      .expect(403);
    const pending = await request(app.getHttpServer())
      .get(path())
      .set('Authorization', reader);
    expect(pending.status).toBe(202);
    expect(pending.headers['retry-after']).toBe('2');
    const job = await app.get(ThumbnailQueueService).queue.getJob(fileId);
    expect(job?.data.fileId).toBe(fileId);
    const connection = createClient({
      url: app.get(ConfigService).getOrThrow('redisUrl'),
    });
    connection.on('error', () => undefined);
    const worker = new Worker(
      THUMBNAIL_QUEUE,
      async (queued) => app.get(ThumbnailService).process(queued.data.fileId),
      { connection, concurrency: 1 },
    );
    try {
      await vi.waitFor(
        async () => {
          const stored = await app
            .get(PrismaService)
            .storedFile.findUniqueOrThrow({
              where: { id: fileId },
            });
          expect(stored.thumbnailStatus).toBe('READY');
        },
        { timeout: 10_000, interval: 100 },
      );
    } finally {
      await worker.close();
      if (connection.isOpen) await connection.close();
    }
    const response = await request(app.getHttpServer())
      .get(path())
      .set('Authorization', reader);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/^image\/webp/);
    expect(response.headers['cache-control']).toBe('private, no-store');
    const metadata = await sharp(response.body as Buffer).metadata();
    expect(metadata.width).toBe(320);
    expect(metadata.height).toBe(240);
    const unchanged = await request(app.getHttpServer())
      .get(path())
      .set('Authorization', reader)
      .set('If-None-Match', response.headers.etag as string);
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers['content-length']).toBeUndefined();
  });

  it('rejects unsupported content and marks a corrupt image as failed', async () => {
    const prisma = app.get(PrismaService);
    const pdfId = randomUUID();
    await prisma.storedFile.create({
      data: {
        id: pdfId,
        projectId,
        storageKey: randomUUID(),
        originalName: 'document.pdf',
        contentType: 'application/pdf',
        status: 'READY',
        scannedAt: new Date(),
        reservationBytes: 1n,
        sizeBytes: 1n,
        sha256: 'a'.repeat(64),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await request(app.getHttpServer())
      .get(path().replace(fileId, pdfId))
      .set('Authorization', reader)
      .expect(415);
    const corruptId = randomUUID();
    const corruptKey = randomUUID();
    await writeFile(join(root, 'temporary', corruptKey), 'not a png');
    await storage.promote(corruptKey);
    await prisma.storedFile.create({
      data: {
        id: corruptId,
        projectId,
        storageKey: corruptKey,
        originalName: 'corrupt.png',
        contentType: 'image/png',
        status: 'READY',
        scannedAt: new Date(),
        thumbnailStatus: 'PENDING',
        reservationBytes: 9n,
        sizeBytes: 9n,
        sha256: 'b'.repeat(64),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await app.get(ThumbnailService).process(corruptId);
    await request(app.getHttpServer())
      .get(path().replace(fileId, corruptId))
      .set('Authorization', reader)
      .expect(422);
  });

  it('hides unscanned and trashed images and removes cached bytes on purge', async () => {
    const prisma = app.get(PrismaService);
    await prisma.storedFile.update({
      where: { id: fileId },
      data: { scannedAt: null },
    });
    await request(app.getHttpServer())
      .get(path())
      .set('Authorization', auth)
      .expect(404);
    await prisma.storedFile.update({
      where: { id: fileId },
      data: { scannedAt: new Date() },
    });
    await request(app.getHttpServer())
      .delete(`/api/v1/projects/${projectId}/files/${fileId}`)
      .set('Authorization', auth)
      .expect(204);
    await request(app.getHttpServer())
      .get(path())
      .set('Authorization', reader)
      .expect(404);
    await request(app.getHttpServer())
      .delete(`/api/v1/projects/${projectId}/trash/${fileId}`)
      .set('Authorization', auth)
      .expect(204);
    expect(await storage.readThumbnail(storageKey)).toBeNull();
  });
});
