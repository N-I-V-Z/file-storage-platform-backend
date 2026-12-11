import { randomUUID } from 'node:crypto';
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

describe('resumable upload sessions (e2e)', () => {
  let app: INestApplication;
  let root: string;
  let auth: string;
  let projectId: string;
  const email = `session-${randomUUID()}@example.com`;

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
      partSizeBytes: 4_194_304,
      offsetBytes: 0,
    });
    const id = created.body.data.id as string;
    const status = await request(app.getHttpServer())
      .get(`/api/v1/projects/${projectId}/upload-sessions/${id}`)
      .set('Authorization', auth)
      .expect(200);
    expect(status.body.data).toMatchObject({ id, offsetBytes: 0, parts: [] });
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
      await request(app.getHttpServer())
        .post(path)
        .set('Authorization', auth)
        .send({
          originalName: `part-${index}.pdf`,
          contentType: 'application/pdf',
          sizeBytes: 1_000_000,
        })
        .expect(201);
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
