import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { configureHttp } from '../src/config/configure-http.js';
import { PrismaService } from '../src/infrastructure/database/prisma.service.js';
import { FilesystemStorage } from '../src/infrastructure/storage/filesystem-storage.js';
import { STORAGE_ADAPTER } from '../src/infrastructure/storage/storage-adapter.js';
import type { StorageAdapter } from '../src/infrastructure/storage/storage-adapter.js';
import { vi } from 'vitest';
import { UploadCapacityService } from '../src/modules/files/upload-capacity.service.js';
import { UploadFinalizeQueueService } from '../src/modules/files/upload-finalize-queue.service.js';
import { UploadFinalizeProcessor } from '../src/modules/files/upload-finalize-processor.service.js';
import { ResumableUploadRepository } from '../src/modules/files/resumable-upload.repository.js';
import { UploadReconciler } from '../src/modules/files/upload-reconciler.js';
import { UploadSessionLockService } from '../src/modules/files/upload-session-lock.service.js';
import { MALWARE_SCANNER } from '../src/infrastructure/scanner/scanner-adapter.js';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';

describe('resumable upload sessions (e2e)', () => {
  let app: INestApplication;
  let root: string;
  let auth: string;
  let projectId: string;
  const email = `session-${randomUUID()}@example.com`;
  const worker = { available: false };
  let scannerMode: 'clean' | 'infected' | 'offline' | 'limit' = 'clean';
  const throttleStorage = new ThrottlerStorageService();

  beforeAll(async () => {
    // Only fixtures created by this suite use the session- email prefix.
    const cleanupModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const cleanupPrisma = cleanupModule.get(PrismaService);
    await cleanupPrisma.storedFile.deleteMany({
      where: {
        project: {
          owner: {
            email: { startsWith: 'session-', endsWith: '@example.com' },
          },
        },
      },
    });
    await cleanupPrisma.user.deleteMany({
      where: { email: { startsWith: 'session-', endsWith: '@example.com' } },
    });
    await cleanupModule.close();
    root = await mkdtemp(join(tmpdir(), 'fsp-session-'));
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(STORAGE_ADAPTER)
      .useFactory({ factory: () => new FilesystemStorage(root) })
      .overrideProvider(UploadFinalizeQueueService)
      .useValue({
        isWorkerAlive: async () => worker.available,
        enqueue: async () => undefined,
      })
      .overrideProvider(MALWARE_SCANNER)
      .useValue({
        scan: async () => {
          if (scannerMode === 'offline') throw new Error('scanner offline');
          if (scannerMode === 'limit')
            throw new Error('Malware scan input exceeds configured size');
          return scannerMode;
        },
      })
      .overrideProvider(ThrottlerStorage)
      .useValue(throttleStorage)
      .compile();
    app = module.createNestApplication();
    configureHttp(app, app.get(ConfigService));
    await app.init();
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
      .send({ name: 'Resumable fixture' })
      .expect(201);
    projectId = project.body.data.id as string;
  });

  afterAll(async () => {
    if (app) {
      const prisma = app.get(PrismaService);
      await prisma.storedFile.deleteMany({
        where: { project: { owner: { email } } },
      });
      await prisma.user.deleteMany({ where: { email } });
      await app.close();
    }
    if (root) await rm(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    throttleStorage.storage.clear();
    (
      throttleStorage as unknown as { hitExpirations: Map<string, unknown> }
    ).hitExpirations.clear();
  });

  async function uploadedSession(
    name: string,
    bytes: Buffer,
    contentType = 'application/pdf',
  ) {
    const project = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Authorization', auth)
      .send({ name })
      .expect(201);
    const id = project.body.data.id as string;
    const base = `/api/v1/projects/${id}/upload-sessions`;
    const created = await request(app.getHttpServer())
      .post(base)
      .set('Authorization', auth)
      .send({
        originalName: 'fixture.pdf',
        contentType,
        sizeBytes: bytes.length,
      })
      .expect(201);
    const sessionId = created.body.data.id as string;
    await request(app.getHttpServer())
      .put(`${base}/${sessionId}/parts/0`)
      .set('Authorization', auth)
      .set('Content-Type', 'application/octet-stream')
      .set('X-Content-SHA256', createHash('sha256').update(bytes).digest('hex'))
      .send(bytes)
      .expect(204);
    return {
      base,
      sessionId,
      fileId: created.body.data.fileId as string,
      projectId: id,
    };
  }

  it('creates a reserved session with a 4 MiB part size and readable offset', async () => {
    const created = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/upload-sessions`)
      .set('Authorization', auth)
      .send({
        originalName: 'test.pdf',
        contentType: 'application/pdf',
        sizeBytes: 5_000_000,
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({
      state: 'uploading',
      originalName: 'test.pdf',
      contentType: 'application/pdf',
      partSizeBytes: 4_194_304,
      offsetBytes: 0,
    });
    const id = created.body.data.id as string;
    const status = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/upload-sessions/${id}`)
      .set('Authorization', auth)
      .expect(200);
    expect(status.body.data).toMatchObject({
      id,
      originalName: 'test.pdf',
      contentType: 'application/pdf',
      offsetBytes: 0,
      parts: [],
    });
  });

  it('rejects a session larger than 512 MiB', async () => {
    await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/upload-sessions`)
      .set('Authorization', auth)
      .send({
        originalName: 'oversized.pdf',
        contentType: 'application/pdf',
        sizeBytes: 536_870_913,
      })
      .expect(413);
  });

  it('hides a session from a different write key and a revoked creator key', async () => {
    const keyPath = `/api/v1/projects/${projectId}/api-keys`;
    const creator = await request(app.getHttpServer())
      .post(keyPath)
      .set('Authorization', auth)
      .send({ name: 'Creator', scopes: ['files:write'] })
      .expect(201);
    const other = await request(app.getHttpServer())
      .post(keyPath)
      .set('Authorization', auth)
      .send({ name: 'Other', scopes: ['files:write'] })
      .expect(201);
    const base = `/api/v1/projects/${projectId}/upload-sessions`;
    const created = await request(app.getHttpServer())
      .post(base)
      .set('Authorization', `ApiKey ${creator.body.data.token as string}`)
      .send({
        originalName: 'secret.pdf',
        contentType: 'application/pdf',
        sizeBytes: 1_000_000,
      })
      .expect(201);
    const path = `${base}/${created.body.data.id as string}`;
    await request(app.getHttpServer())
      .get(path)
      .set('Authorization', `ApiKey ${other.body.data.token as string}`)
      .expect(404);
    await request(app.getHttpServer())
      .delete(path)
      .set('Authorization', `ApiKey ${other.body.data.token as string}`)
      .expect(404);
    await request(app.getHttpServer())
      .get(path)
      .set('Authorization', auth)
      .expect(200);
    await request(app.getHttpServer())
      .delete(`${keyPath}/${creator.body.data.id as string}`)
      .set('Authorization', auth)
      .expect(204);
    await request(app.getHttpServer())
      .get(path)
      .set('Authorization', `ApiKey ${creator.body.data.token as string}`)
      .expect(401);
  });

  it('does not reserve space for an unknown folder', async () => {
    const prisma = app.get(PrismaService);
    const before = await prisma.project.findUniqueOrThrow({
      where: { id: projectId },
    });
    await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/upload-sessions`)
      .set('Authorization', auth)
      .send({
        originalName: 'folder.pdf',
        contentType: 'application/pdf',
        sizeBytes: 1_000_000,
        folderName: 'missing',
      })
      .expect(404);
    const after = await prisma.project.findUniqueOrThrow({
      where: { id: projectId },
    });
    expect(after.reservedBytes).toBe(before.reservedBytes);
  });

  it('acknowledges ordered 4 MiB and final parts, and rejects changed replay', async () => {
    const project = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Authorization', auth)
      .send({ name: 'Part stream' })
      .expect(201);
    const partProjectId = project.body.data.id as string;
    const base = `/api/v1/projects/${partProjectId}/upload-sessions`;
    const created = await request(app.getHttpServer())
      .post(base)
      .set('Authorization', auth)
      .send({
        originalName: 'parts.pdf',
        contentType: 'application/pdf',
        sizeBytes: 4_194_307,
      })
      .expect(201);
    const sessionId = created.body.data.id as string;
    const bytes = Buffer.alloc(4_194_304, 7);
    bytes.write('%PDF-', 0);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const path = `${base}/${sessionId}/parts/0`;
    await request(app.getHttpServer())
      .put(`${base}/${sessionId}/parts/1`)
      .set('Authorization', auth)
      .set('Content-Type', 'application/octet-stream')
      .set('X-Content-SHA256', digest)
      .send(bytes)
      .expect(409);
    await request(app.getHttpServer())
      .put(path)
      .set('Authorization', auth)
      .set('Content-Type', 'application/octet-stream')
      .set('X-Content-SHA256', digest.toUpperCase())
      .send(bytes)
      .expect(400);
    await request(app.getHttpServer())
      .put(path)
      .set('Authorization', auth)
      .set('Origin', 'http://localhost:3000')
      .set('Content-Type', 'application/octet-stream')
      .set('X-Content-SHA256', digest)
      .send(bytes)
      .expect(204)
      .expect('Upload-Offset', '4194304')
      .expect('Access-Control-Expose-Headers', /Upload-Offset/);
    await request(app.getHttpServer())
      .put(path)
      .set('Authorization', auth)
      .set('Content-Type', 'application/octet-stream')
      .set('X-Content-SHA256', digest)
      .send(bytes)
      .expect(204)
      .expect('Upload-Offset', '4194304');
    const changed = Buffer.from(bytes);
    changed[100] = 1;
    await request(app.getHttpServer())
      .put(path)
      .set('Authorization', auth)
      .set('Content-Type', 'application/octet-stream')
      .set(
        'X-Content-SHA256',
        createHash('sha256').update(changed).digest('hex'),
      )
      .send(changed)
      .expect(409);
    const final = Buffer.from('end');
    await request(app.getHttpServer())
      .put(`${base}/${sessionId}/parts/1`)
      .set('Authorization', auth)
      .set('Content-Type', 'application/octet-stream')
      .set('X-Content-SHA256', createHash('sha256').update(final).digest('hex'))
      .send(final)
      .expect(204)
      .expect('Upload-Offset', '4194307');
    const status = await request(app.getHttpServer())
      .get(`${base}/${sessionId}`)
      .set('Authorization', auth)
      .expect(200);
    expect(status.body.data).toMatchObject({
      offsetBytes: 4_194_307,
      parts: [
        { number: 0, sizeBytes: 4_194_304, sha256: digest },
        { number: 1, sizeBytes: 3 },
      ],
    });
  });

  it('accepts 21 ordered parts within the one-minute part throttle', async () => {
    const project = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Authorization', auth)
      .send({ name: 'Part throttle' })
      .expect(201);
    const partProjectId = project.body.data.id as string;
    const base = `/api/v1/projects/${partProjectId}/upload-sessions`;
    const created = await request(app.getHttpServer())
      .post(base)
      .set('Authorization', auth)
      .send({
        originalName: 'large.pdf',
        contentType: 'application/pdf',
        sizeBytes: 21 * 4_194_304,
      })
      .expect(201);
    const bytes = Buffer.alloc(4_194_304, 3);
    bytes.write('%PDF-', 0);
    const digest = createHash('sha256').update(bytes).digest('hex');
    for (let number = 0; number < 21; number++) {
      await request(app.getHttpServer())
        .put(`${base}/${created.body.data.id as string}/parts/${number}`)
        .set('Authorization', auth)
        .set('Content-Type', 'application/octet-stream')
        .set('X-Content-SHA256', digest)
        .send(bytes)
        .expect(204)
        .expect('Upload-Offset', String((number + 1) * 4_194_304));
    }
  }, 30_000);

  it('uploads and downloads a 50 MiB file across thirteen parts', async () => {
    const bytes = Buffer.alloc(50 * 1024 * 1024, 65);
    bytes.write('%PDF-', 0);
    const checksum = createHash('sha256').update(bytes).digest('hex');
    const project = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Authorization', auth)
      .send({ name: 'Large roundtrip' })
      .expect(201);
    const id = project.body.data.id as string;
    const base = `/api/v1/projects/${id}/upload-sessions`;
    const created = await request(app.getHttpServer())
      .post(base)
      .set('Authorization', auth)
      .send({
        originalName: 'roundtrip.pdf',
        contentType: 'application/pdf',
        sizeBytes: bytes.length,
      })
      .expect(201);
    const sessionId = created.body.data.id as string;
    const partSize = 4_194_304;
    for (let number = 0; number < 13; number++) {
      const part = bytes.subarray(
        number * partSize,
        Math.min((number + 1) * partSize, bytes.length),
      );
      await request(app.getHttpServer())
        .put(`${base}/${sessionId}/parts/${number}`)
        .set('Authorization', auth)
        .set('Content-Type', 'application/octet-stream')
        .set(
          'X-Content-SHA256',
          createHash('sha256').update(part).digest('hex'),
        )
        .send(part)
        .expect(204)
        .expect(
          'Upload-Offset',
          String(Math.min((number + 1) * partSize, bytes.length)),
        );
    }
    worker.available = true;
    try {
      await request(app.getHttpServer())
        .post(`${base}/${sessionId}/complete`)
        .set('Authorization', auth)
        .send({ sha256: checksum })
        .expect(202);
      await app.get(UploadFinalizeProcessor).process(sessionId);
      const ready = await request(app.getHttpServer())
        .get(`${base}/${sessionId}`)
        .set('Authorization', auth)
        .expect(200);
      expect(ready.body.data).toMatchObject({
        state: 'ready',
        file: { sha256: checksum, sizeBytes: bytes.length },
      });
      const download = await request(app.getHttpServer())
        .get(
          `/api/v1/projects/${id}/files/${created.body.data.fileId as string}/download`,
        )
        .set('Authorization', auth)
        .expect(200);
      expect(download.body).toHaveLength(bytes.length);
      expect(
        createHash('sha256')
          .update(download.body as Buffer)
          .digest('hex'),
      ).toBe(checksum);
      const quota = await app
        .get(PrismaService)
        .project.findUniqueOrThrow({ where: { id } });
      expect(quota.usedBytes).toBe(BigInt(bytes.length));
      expect(quota.reservedBytes).toBe(0n);
    } finally {
      worker.available = false;
    }
  }, 60_000);

  it('shares the active-stream budget with one-shot uploads', async () => {
    const capacity = app.get(UploadCapacityService);
    const config = app.get(ConfigService);
    const releases = Array.from(
      { length: config.getOrThrow<number>('maxConcurrentUploads') },
      () => capacity.acquire(),
    );
    try {
      const project = await request(app.getHttpServer())
        .post('/api/v1/projects')
        .set('Authorization', auth)
        .send({ name: 'Capacity' })
        .expect(201);
      const id = project.body.data.id as string;
      const base = `/api/v1/projects/${id}/upload-sessions`;
      const created = await request(app.getHttpServer())
        .post(base)
        .set('Authorization', auth)
        .send({
          originalName: 'x.pdf',
          contentType: 'application/pdf',
          sizeBytes: 3,
        })
        .expect(201);
      const bytes = Buffer.from('abc');
      await request(app.getHttpServer())
        .put(`${base}/${created.body.data.id as string}/parts/0`)
        .set('Authorization', auth)
        .set('Content-Type', 'application/octet-stream')
        .set(
          'X-Content-SHA256',
          createHash('sha256').update(bytes).digest('hex'),
        )
        .send(bytes)
        .expect(429);
      await request(app.getHttpServer())
        .post(`/api/v1/projects/${id}/files`)
        .set('Authorization', auth)
        .attach('file', Buffer.from('%PDF-test'), {
          filename: 'x.pdf',
          contentType: 'application/pdf',
        })
        .expect(429);
    } finally {
      releases.forEach((release) => release());
    }
  });

  it('rejects incomplete completion and keeps the reserved file private', async () => {
    const project = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Authorization', auth)
      .send({ name: 'Completion' })
      .expect(201);
    const completionProjectId = project.body.data.id as string;
    const base = `/api/v1/projects/${completionProjectId}/upload-sessions`;
    const created = await request(app.getHttpServer())
      .post(base)
      .set('Authorization', auth)
      .send({
        originalName: 'pending.pdf',
        contentType: 'application/pdf',
        sizeBytes: 3,
      })
      .expect(201);
    const sessionId = created.body.data.id as string;
    await request(app.getHttpServer())
      .post(`${base}/${sessionId}/complete`)
      .set('Authorization', auth)
      .send({})
      .expect(409);
    const listed = await request(app.getHttpServer())
      .get(`/api/v1/projects/${completionProjectId}/files`)
      .set('Authorization', auth)
      .expect(200);
    expect(JSON.stringify(listed.body.data)).not.toContain(
      created.body.data.fileId,
    );
  });

  it('returns 503 without a worker, then completes once and exposes READY metadata', async () => {
    const project = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Authorization', auth)
      .send({ name: 'Finalized' })
      .expect(201);
    const finalizeProjectId = project.body.data.id as string;
    const base = `/api/v1/projects/${finalizeProjectId}/upload-sessions`;
    const bytes = Buffer.from('%PDF-1.7\nfinalized bytes');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const created = await request(app.getHttpServer())
      .post(base)
      .set('Authorization', auth)
      .send({
        originalName: 'final.pdf',
        contentType: 'application/pdf',
        sizeBytes: bytes.length,
      })
      .expect(201);
    const id = created.body.data.id as string;
    await request(app.getHttpServer())
      .put(`${base}/${id}/parts/0`)
      .set('Authorization', auth)
      .set('Content-Type', 'application/octet-stream')
      .set('X-Content-SHA256', sha256)
      .send(bytes)
      .expect(204);
    await request(app.getHttpServer())
      .post(`${base}/${id}/complete`)
      .set('Authorization', auth)
      .send({ sha256 })
      .expect(503);
    worker.available = true;
    try {
      await request(app.getHttpServer())
        .post(`${base}/${id}/complete`)
        .set('Authorization', auth)
        .send({ sha256 })
        .expect(202)
        .expect('Retry-After', '2');
      for (let index = 0; index < 30; index++) {
        const status = await request(app.getHttpServer())
          .get(`${base}/${id}`)
          .set('Authorization', auth)
          .expect(200);
        expect(status.body.data.state).toBe('processing');
      }
      await request(app.getHttpServer())
        .get(
          `/api/v1/projects/${finalizeProjectId}/files/${created.body.data.fileId as string}/download`,
        )
        .set('Authorization', auth)
        .expect(404);
      await request(app.getHttpServer())
        .delete(`${base}/${id}`)
        .set('Authorization', auth)
        .expect(409);
      await app.get(UploadFinalizeProcessor).process(id);
      const ready = await request(app.getHttpServer())
        .get(`${base}/${id}`)
        .set('Authorization', auth)
        .expect(200);
      expect(ready.body.data).toMatchObject({
        state: 'ready',
        file: {
          id: created.body.data.fileId,
          sizeBytes: bytes.length,
          sha256,
          status: 'ready',
        },
      });
      const replay = await request(app.getHttpServer())
        .post(`${base}/${id}/complete`)
        .set('Authorization', auth)
        .send({ sha256 })
        .expect(200);
      await request(app.getHttpServer())
        .delete(`${base}/${id}`)
        .set('Authorization', auth)
        .expect(409);
      expect(replay.body.data).toMatchObject({
        id: created.body.data.fileId,
        sha256,
      });
      const prisma = app.get(PrismaService);
      expect(
        await prisma.auditEvent.count({
          where: {
            resourceId: created.body.data.fileId as string,
            action: 'FILE_UPLOADED',
          },
        }),
      ).toBe(1);
      const file = await prisma.storedFile.findUniqueOrThrow({
        where: { id: created.body.data.fileId as string },
      });
      await app
        .get(UploadFinalizeProcessor)
        .fail(id, file.id, file.storageKey, 'FINALIZER_FAILED');
      expect(
        (await prisma.storedFile.findUniqueOrThrow({ where: { id: file.id } }))
          .status,
      ).toBe('READY');
      const object = await app
        .get<StorageAdapter>(STORAGE_ADAPTER)
        .openObject(file.storageKey);
      await object.close();
    } finally {
      worker.available = false;
    }
  });

  it('reports scanner size configuration failure without five opaque retries', async () => {
    worker.available = true;
    scannerMode = 'limit';
    try {
      const fixture = await uploadedSession(
        'Scanner size limit',
        Buffer.from('%PDF-size-limit'),
      );
      await request(app.getHttpServer())
        .post(`${fixture.base}/${fixture.sessionId}/complete`)
        .set('Authorization', auth)
        .send({})
        .expect(202);
      await app.get(UploadFinalizeProcessor).process(fixture.sessionId);
      const status = await request(app.getHttpServer())
        .get(`${fixture.base}/${fixture.sessionId}`)
        .set('Authorization', auth)
        .expect(200);
      expect(status.body.data).toMatchObject({
        state: 'failed',
        failureCode: 'SCAN_SIZE_LIMIT_EXCEEDED',
      });
      expect(
        await app.get(PrismaService).storedFile.findUnique({
          where: { id: fixture.fileId },
        }),
      ).toBeNull();
    } finally {
      scannerMode = 'clean';
      worker.available = false;
    }
  });

  it('keeps a finalizing file safe when the processing deadline passes', async () => {
    worker.available = true;
    const storage = app.get<StorageAdapter>(STORAGE_ADAPTER);
    const prisma = app.get(PrismaService);
    const bytes = Buffer.from('%PDF-finalize-lock');
    const fixture = await uploadedSession('Finalization lock race', bytes);
    let signalStarted!: () => void;
    let releasePromote!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const continuePromote = new Promise<void>((resolve) => {
      releasePromote = resolve;
    });
    const promote = storage.promote.bind(storage);
    const spy = vi.spyOn(storage, 'promote').mockImplementation(async (key) => {
      signalStarted();
      await continuePromote;
      await promote(key);
    });
    let processing: Promise<void> | undefined;
    try {
      await request(app.getHttpServer())
        .post(`${fixture.base}/${fixture.sessionId}/complete`)
        .set('Authorization', auth)
        .send({})
        .expect(202);
      processing = app.get(UploadFinalizeProcessor).process(fixture.sessionId);
      await started;
      await prisma.uploadSession.update({
        where: { id: fixture.sessionId },
        data: { processingDeadline: new Date(Date.now() - 1000) },
      });
      await app.get(UploadReconciler).run();
      const during = await prisma.uploadSession.findUniqueOrThrow({
        where: { id: fixture.sessionId },
      });
      expect(during.status).toBe('VERIFIED');
      releasePromote();
      await processing;
      const ready = await prisma.uploadSession.findUniqueOrThrow({
        where: { id: fixture.sessionId },
      });
      expect(ready.status).toBe('READY');
      const file = await prisma.storedFile.findUniqueOrThrow({
        where: { id: fixture.fileId },
      });
      expect(file.status).toBe('READY');
      const handle = await storage.openObject(file.storageKey);
      await handle.close();
    } finally {
      releasePromote();
      await processing?.catch(() => undefined);
      spy.mockRestore();
      worker.available = false;
    }
  });

  it('fails an incorrect full checksum and releases its reservation', async () => {
    worker.available = true;
    try {
      const fixture = await uploadedSession(
        'Wrong full checksum',
        Buffer.from('%PDF-bad checksum'),
      );
      await request(app.getHttpServer())
        .post(`${fixture.base}/${fixture.sessionId}/complete`)
        .set('Authorization', auth)
        .send({ sha256: '0'.repeat(64) })
        .expect(202);
      await app.get(UploadFinalizeProcessor).process(fixture.sessionId);
      const status = await request(app.getHttpServer())
        .get(`${fixture.base}/${fixture.sessionId}`)
        .set('Authorization', auth)
        .expect(200);
      expect(status.body.data).toMatchObject({
        state: 'failed',
        failureCode: 'CHECKSUM_MISMATCH',
      });
      const project = await app
        .get(PrismaService)
        .project.findUniqueOrThrow({ where: { id: fixture.projectId } });
      expect(project.reservedBytes).toBe(0n);
    } finally {
      worker.available = false;
    }
  });

  it('recovers a crash after a verified object was promoted without duplicate audit', async () => {
    worker.available = true;
    try {
      const bytes = Buffer.from('%PDF-crash recovery');
      const fixture = await uploadedSession('Promote recovery', bytes);
      await request(app.getHttpServer())
        .post(`${fixture.base}/${fixture.sessionId}/complete`)
        .set('Authorization', auth)
        .send({})
        .expect(202);
      const repository = app.get(ResumableUploadRepository);
      const file = await repository.findFileMetadata(fixture.fileId);
      expect(file).not.toBeNull();
      await repository.markVerified(
        fixture.sessionId,
        createHash('sha256').update(bytes).digest('hex'),
      );
      await app.get<StorageAdapter>(STORAGE_ADAPTER).promote(file!.storageKey);
      await app.get(UploadFinalizeProcessor).process(fixture.sessionId);
      await app.get(UploadFinalizeProcessor).process(fixture.sessionId);
      const status = await request(app.getHttpServer())
        .get(`${fixture.base}/${fixture.sessionId}`)
        .set('Authorization', auth)
        .expect(200);
      expect(status.body.data.state).toBe('ready');
      expect(
        await app.get(PrismaService).auditEvent.count({
          where: { resourceId: fixture.fileId, action: 'FILE_UPLOADED' },
        }),
      ).toBe(1);
    } finally {
      worker.available = false;
    }
  });

  it('marks bad signatures and infected files FAILED without retaining quota', async () => {
    worker.available = true;
    try {
      for (const scenario of [
        {
          name: 'Bad signature',
          bytes: Buffer.from('not a PDF'),
          scanner: 'clean' as const,
          code: 'INVALID_FILE_SIGNATURE',
        },
        {
          name: 'Malware',
          bytes: Buffer.from('%PDF-infected'),
          scanner: 'infected' as const,
          code: 'MALWARE_DETECTED',
        },
      ]) {
        scannerMode = scenario.scanner;
        const fixture = await uploadedSession(scenario.name, scenario.bytes);
        await request(app.getHttpServer())
          .post(`${fixture.base}/${fixture.sessionId}/complete`)
          .set('Authorization', auth)
          .send({})
          .expect(202);
        await app.get(UploadFinalizeProcessor).process(fixture.sessionId);
        const status = await request(app.getHttpServer())
          .get(`${fixture.base}/${fixture.sessionId}`)
          .set('Authorization', auth)
          .expect(200);
        expect(status.body.data).toMatchObject({
          state: 'failed',
          failureCode: scenario.code,
        });
        const project = await app
          .get(PrismaService)
          .project.findUniqueOrThrow({ where: { id: fixture.projectId } });
        expect(project.reservedBytes).toBe(0n);
        expect(project.usedBytes).toBe(0n);
      }
    } finally {
      scannerMode = 'clean';
      worker.available = false;
    }
  });

  it('keeps scanner outages retryable and finalizes after recovery', async () => {
    worker.available = true;
    scannerMode = 'offline';
    try {
      const fixture = await uploadedSession(
        'Scanner retry',
        Buffer.from('%PDF-retry'),
      );
      await request(app.getHttpServer())
        .post(`${fixture.base}/${fixture.sessionId}/complete`)
        .set('Authorization', auth)
        .send({})
        .expect(202);
      await expect(
        app.get(UploadFinalizeProcessor).process(fixture.sessionId),
      ).rejects.toThrow('scanner offline');
      const pending = await request(app.getHttpServer())
        .get(`${fixture.base}/${fixture.sessionId}`)
        .set('Authorization', auth)
        .expect(200);
      expect(pending.body.data.state).toBe('processing');
      scannerMode = 'clean';
      await app.get(UploadFinalizeProcessor).process(fixture.sessionId);
      const ready = await request(app.getHttpServer())
        .get(`${fixture.base}/${fixture.sessionId}`)
        .set('Authorization', auth)
        .expect(200);
      expect(ready.body.data.state).toBe('ready');
    } finally {
      scannerMode = 'clean';
      worker.available = false;
    }
  });

  it('cancels an active session idempotently and releases temporary bytes and quota', async () => {
    const fixture = await uploadedSession(
      'Cancelled upload',
      Buffer.from('%PDF-cancel'),
    );
    await request(app.getHttpServer())
      .delete(`/api/v1/projects/${fixture.projectId}`)
      .set('Authorization', auth)
      .expect(409);
    await request(app.getHttpServer())
      .delete(`${fixture.base}/${fixture.sessionId}`)
      .set('Authorization', auth)
      .expect(204);
    await request(app.getHttpServer())
      .delete(`${fixture.base}/${fixture.sessionId}`)
      .set('Authorization', auth)
      .expect(204);
    const project = await app
      .get(PrismaService)
      .project.findUniqueOrThrow({ where: { id: fixture.projectId } });
    expect(project.reservedBytes).toBe(0n);
    expect(project.usedBytes).toBe(0n);
    const status = await request(app.getHttpServer())
      .get(`${fixture.base}/${fixture.sessionId}`)
      .set('Authorization', auth)
      .expect(200);
    expect(status.body.data.state).toBe('cancelled');
  });

  it('retries file cleanup after temporary storage fails once', async () => {
    const fixture = await uploadedSession(
      'Cleanup retry',
      Buffer.from('%PDF-cleanup'),
    );
    const storage = app.get<StorageAdapter>(STORAGE_ADAPTER);
    const originalRemove = storage.remove.bind(storage);
    const remove = vi
      .spyOn(storage, 'remove')
      .mockRejectedValueOnce(new Error('temporary I/O failure'))
      .mockImplementation(originalRemove);
    try {
      await request(app.getHttpServer())
        .delete(`${fixture.base}/${fixture.sessionId}`)
        .set('Authorization', auth)
        .expect(204);
      const before = await app
        .get(PrismaService)
        .project.findUniqueOrThrow({ where: { id: fixture.projectId } });
      expect(before.reservedBytes).toBeGreaterThan(0n);
      await app.get(UploadReconciler).run();
      const after = await app
        .get(PrismaService)
        .project.findUniqueOrThrow({ where: { id: fixture.projectId } });
      expect(after.reservedBytes).toBe(0n);
    } finally {
      remove.mockRestore();
    }
  });

  it('expires uploading sessions but preserves processing until its own deadline', async () => {
    const prisma = app.get(PrismaService);
    const active = await uploadedSession(
      'Expired upload',
      Buffer.from('%PDF-expire'),
    );
    await prisma.uploadSession.update({
      where: { id: active.sessionId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await app.get(UploadReconciler).run();
    await request(app.getHttpServer())
      .get(`${active.base}/${active.sessionId}`)
      .set('Authorization', auth)
      .expect(410);
    const expiredProject = await prisma.project.findUniqueOrThrow({
      where: { id: active.projectId },
    });
    expect(expiredProject.reservedBytes).toBe(0n);

    worker.available = true;
    try {
      const processing = await uploadedSession(
        'Processing expiry',
        Buffer.from('%PDF-processing'),
      );
      await request(app.getHttpServer())
        .post(`${processing.base}/${processing.sessionId}/complete`)
        .set('Authorization', auth)
        .send({})
        .expect(202);
      await prisma.uploadSession.update({
        where: { id: processing.sessionId },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await app.get(UploadReconciler).run();
      const stillProcessing = await request(app.getHttpServer())
        .get(`${processing.base}/${processing.sessionId}`)
        .set('Authorization', auth)
        .expect(200);
      expect(stillProcessing.body.data.state).toBe('processing');
      await prisma.uploadSession.update({
        where: { id: processing.sessionId },
        data: { processingDeadline: new Date(Date.now() - 1000) },
      });
      await app.get(UploadReconciler).run();
      const failed = await request(app.getHttpServer())
        .get(`${processing.base}/${processing.sessionId}`)
        .set('Authorization', auth)
        .expect(200);
      expect(failed.body.data).toMatchObject({
        state: 'failed',
        failureCode: 'PROCESSING_TIMEOUT',
      });
      const project = await prisma.project.findUniqueOrThrow({
        where: { id: processing.projectId },
      });
      expect(project.reservedBytes).toBe(0n);
    } finally {
      worker.available = false;
    }
  }, 30_000);

  it('holds a cross-process lock while rejecting another part and expiry cleanup', async () => {
    const prisma = app.get(PrismaService);
    const locks = app.get(UploadSessionLockService);
    const bytes = Buffer.from('%PDF-lock-race');
    const fixture = await uploadedSession('Part lock race', bytes);
    const original = await prisma.uploadSession.findUniqueOrThrow({
      where: { id: fixture.sessionId },
    });
    const result = await locks.tryRun(fixture.sessionId, async () => {
      const replay = await request(app.getHttpServer())
        .put(`${fixture.base}/${fixture.sessionId}/parts/0`)
        .set('Authorization', auth)
        .set('Content-Type', 'application/octet-stream')
        .set(
          'X-Content-SHA256',
          createHash('sha256').update(bytes).digest('hex'),
        )
        .send(bytes);
      expect(replay.status).toBe(409);
      await prisma.uploadSession.update({
        where: { id: fixture.sessionId },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await app.get(UploadReconciler).run();
      const during = await prisma.uploadSession.findUniqueOrThrow({
        where: { id: fixture.sessionId },
      });
      expect(during.status).toBe('UPLOADING');
    });
    expect(result.acquired).toBe(true);
    await app.get(UploadReconciler).run();
    const expired = await prisma.uploadSession.findUniqueOrThrow({
      where: { id: fixture.sessionId },
    });
    expect(expired.status).toBe('EXPIRED');
    expect(expired.offsetBytes).toBe(original.offsetBytes);
  });

  it('reserves quota atomically across simultaneous session creation', async () => {
    const prisma = app.get(PrismaService);
    const project = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Authorization', auth)
      .send({ name: 'Quota race' })
      .expect(201);
    const raceProjectId = project.body.data.id as string;
    await prisma.project.update({
      where: { id: raceProjectId },
      data: { quotaBytes: 1_000_000n },
    });
    const create = () =>
      request(app.getHttpServer())
        .post(`/api/v1/projects/${raceProjectId}/upload-sessions`)
        .set('Authorization', auth)
        .send({
          originalName: 'race.pdf',
          contentType: 'application/pdf',
          sizeBytes: 1_000_000,
        });
    const results = await Promise.all([create(), create()]);
    expect(
      results.map((result) => result.status).sort((a, b) => a - b),
    ).toEqual([201, 413]);
    const after = await prisma.project.findUniqueOrThrow({
      where: { id: raceProjectId },
    });
    expect(after.reservedBytes).toBe(1_000_000n);
  });

  it('rejects creation when storage headroom is exhausted', async () => {
    const storage = app.get<StorageAdapter>(STORAGE_ADAPTER);
    const free = vi.spyOn(storage, 'freeBytes').mockResolvedValue(0n);
    try {
      const prisma = app.get(PrismaService);
      const before = await prisma.project.findUniqueOrThrow({
        where: { id: projectId },
      });
      await request(app.getHttpServer())
        .post(`/api/v1/projects/${projectId}/upload-sessions`)
        .set('Authorization', auth)
        .send({
          originalName: 'disk.pdf',
          contentType: 'application/pdf',
          sizeBytes: 1000,
        })
        .expect(507);
      const after = await prisma.project.findUniqueOrThrow({
        where: { id: projectId },
      });
      expect(after.reservedBytes).toBe(before.reservedBytes);
    } finally {
      free.mockRestore();
    }
  });

  it('caps active sessions at eight per project without extra reservations', async () => {
    const prisma = app.get(PrismaService);
    const path = `/api/v1/projects/${projectId}/upload-sessions`;
    const existing = await prisma.uploadSession.count({
      where: { projectId, status: 'UPLOADING' },
    });
    for (let index = existing; index < 8; index++) {
      const result = await request(app.getHttpServer())
        .post(path)
        .set('Authorization', auth)
        .send({
          originalName: `part-${index}.pdf`,
          contentType: 'application/pdf',
          sizeBytes: 1_000_000,
        });
      expect(result.status, JSON.stringify(result.body)).toBe(201);
    }
    const before = await prisma.project.findUniqueOrThrow({
      where: { id: projectId },
    });
    await request(app.getHttpServer())
      .post(path)
      .set('Authorization', auth)
      .send({
        originalName: 'extra.pdf',
        contentType: 'application/pdf',
        sizeBytes: 1_000_000,
      })
      .expect(429);
    const after = await prisma.project.findUniqueOrThrow({
      where: { id: projectId },
    });
    expect(after.reservedBytes).toBe(before.reservedBytes);
    expect(
      await prisma.uploadSession.count({
        where: { projectId, status: 'UPLOADING' },
      }),
    ).toBe(8);
  });

  it('caps active sessions globally at 32', async () => {
    const prisma = app.get(PrismaService);
    const active = await prisma.uploadSession.count({
      where: { status: { in: ['UPLOADING', 'PROCESSING', 'VERIFIED'] } },
    });
    let remaining = 32 - active;
    while (remaining > 0) {
      const project = await request(app.getHttpServer())
        .post('/api/v1/projects')
        .set('Authorization', auth)
        .send({ name: `Global ${remaining}` })
        .expect(201);
      const count = Math.min(remaining, 8);
      await prisma.uploadSession.createMany({
        data: Array.from({ length: count }, () => ({
          projectId: project.body.data.id as string,
          fileId: randomUUID(),
          actorType: 'USER',
          actorId: randomUUID(),
          sizeBytes: 1n,
          expiresAt: new Date(Date.now() + 60_000),
        })),
      });
      remaining -= count;
    }
    await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/upload-sessions`)
      .set('Authorization', auth)
      .send({
        originalName: 'global.pdf',
        contentType: 'application/pdf',
        sizeBytes: 1000,
      })
      .expect(429);
  });
});
