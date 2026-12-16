import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { configureHttp } from '../src/config/configure-http.js';
import { PrismaService } from '../src/infrastructure/database/prisma.service.js';
import { FilesystemStorage } from '../src/infrastructure/storage/filesystem-storage.js';
import { STORAGE_ADAPTER } from '../src/infrastructure/storage/storage-adapter.js';

describe('project completion webhooks (e2e)', () => {
  let app: INestApplication;
  let root: string;
  let projectId: string;
  let ownerAuth: string;
  let otherAuth: string;
  const ownerEmail = `webhook-${randomUUID()}@example.com`;
  const otherEmail = `webhook-${randomUUID()}@example.com`;
  const endpoint = () => `/api/v1/projects/${projectId}/webhooks`;

  async function account(email: string) {
    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({ email, password: 'long-test-password' })
      .expect(201);
    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: 'long-test-password' })
      .expect(200);
    return `Bearer ${response.body.data.accessToken as string}`;
  }

  beforeAll(async () => {
    process.env.WEBHOOK_ENCRYPTION_KEY = 'a'.repeat(64);
    const { AppModule } = await import('../src/app.module.js');
    root = await mkdtemp(join(tmpdir(), 'fsp-webhook-'));
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(STORAGE_ADAPTER)
      .useValue(new FilesystemStorage(root))
      .compile();
    app = module.createNestApplication();
    configureHttp(app, app.get(ConfigService));
    await app.init();
    ownerAuth = await account(ownerEmail);
    otherAuth = await account(otherEmail);
    const project = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Authorization', ownerAuth)
      .send({ name: 'Webhook test' })
      .expect(201);
    projectId = project.body.data.id as string;
  });

  afterAll(async () => {
    if (app) {
      await app.get(PrismaService).user.deleteMany({
        where: { email: { in: [ownerEmail, otherEmail] } },
      });
      await app.close();
    }
    if (root) await rm(root, { recursive: true, force: true });
    delete process.env.WEBHOOK_ENCRYPTION_KEY;
  });

  it('allows only the project owner to configure an HTTPS callback and exposes its secret once', async () => {
    const body = {
      url: 'https://hooks.example.com/storage',
      events: ['file.ready', 'upload.failed'],
    };
    await request(app.getHttpServer())
      .post(endpoint())
      .set('Authorization', otherAuth)
      .send(body)
      .expect(404);
    await request(app.getHttpServer()).post(endpoint()).send(body).expect(401);
    await request(app.getHttpServer())
      .post(endpoint())
      .set('X-API-Key', 'not-a-jwt')
      .send(body)
      .expect(401);
    const created = await request(app.getHttpServer())
      .post(endpoint())
      .set('Authorization', ownerAuth)
      .send(body)
      .expect(201);
    const secret = created.body.data.secret as string;
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    const listed = await request(app.getHttpServer())
      .get(endpoint())
      .set('Authorization', ownerAuth)
      .expect(200);
    expect(listed.body.data).toEqual(
      expect.objectContaining({ url: body.url, events: body.events }),
    );
    expect(JSON.stringify(listed.body)).not.toContain(secret);
    const deliveries = await request(app.getHttpServer())
      .get(`${endpoint()}/deliveries`)
      .set('Authorization', ownerAuth)
      .expect(200);
    expect(deliveries.body.data).toEqual([]);
    const rotated = await request(app.getHttpServer())
      .post(endpoint())
      .set('Authorization', ownerAuth)
      .send(body)
      .expect(201);
    expect(rotated.body.data.secret).not.toBe(secret);
    await request(app.getHttpServer())
      .delete(endpoint())
      .set('Authorization', ownerAuth)
      .expect(204);
    const afterRevoke = await request(app.getHttpServer())
      .get(endpoint())
      .set('Authorization', ownerAuth)
      .expect(200);
    expect(afterRevoke.body.data).toBeNull();
  });

  it('rejects private or ambiguous destination URLs', async () => {
    for (const url of [
      'http://hooks.example.com/path',
      'https://127.0.0.1/callback',
      'https://user:pass@hooks.example.com/callback',
      'https://hooks.example.com:8443/callback',
    ]) {
      await request(app.getHttpServer())
        .post(endpoint())
        .set('Authorization', ownerAuth)
        .send({ url, events: ['file.ready'] })
        .expect(400);
    }
  });
});
