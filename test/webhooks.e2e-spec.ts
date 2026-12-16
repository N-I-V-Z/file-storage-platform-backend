import { createHmac, randomUUID } from 'node:crypto';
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
import { ResumableUploadRepository } from '../src/modules/files/resumable-upload.repository.js';
import { QuotasRepository } from '../src/modules/quotas/quotas.repository.js';
import { WebhookDeliveryService } from '../src/modules/webhooks/webhook-delivery.service.js';
import {
  WebhookHttpSender,
  createSafeWebhookLookup,
  isPublicWebhookAddress,
} from '../src/modules/webhooks/webhook-http-sender.js';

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
  }, 30_000);

  afterAll(async () => {
    if (app) {
      const prisma = app.get(PrismaService);
      await prisma.storedFile.deleteMany({ where: { projectId } });
      await prisma.user.deleteMany({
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

  it('records READY and FAILED session events once in the status transaction', async () => {
    await request(app.getHttpServer())
      .post(endpoint())
      .set('Authorization', ownerAuth)
      .send({
        url: 'https://hooks.example.com/storage',
        events: ['file.ready', 'upload.failed'],
      })
      .expect(201);
    const prisma = app.get(PrismaService);
    const sessions = app.get(ResumableUploadRepository);
    for (const [status, eventType] of [
      ['READY', 'file.ready'],
      ['FAILED', 'upload.failed'],
    ] as const) {
      const fileId = randomUUID();
      const sessionId = randomUUID();
      await prisma.storedFile.create({
        data: {
          id: fileId,
          projectId,
          storageKey: randomUUID(),
          originalName: 'test.pdf',
          contentType: 'application/pdf',
          reservationBytes: 1n,
          status: status === 'READY' ? 'READY' : 'UPLOADING',
          sizeBytes: status === 'READY' ? 1n : null,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      await prisma.uploadSession.create({
        data: {
          id: sessionId,
          projectId,
          fileId,
          actorType: 'USER',
          actorId: randomUUID(),
          status: 'VERIFIED',
          sizeBytes: 1n,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      if (status === 'READY') {
        await sessions.markReady(sessionId);
        await sessions.markReady(sessionId);
      } else {
        await sessions.markFailed(sessionId, 'CHECKSUM_MISMATCH');
        await sessions.markFailed(sessionId, 'CHECKSUM_MISMATCH');
      }
      const deliveries = await prisma.webhookDelivery.findMany({
        where: { uploadSessionId: sessionId },
      });
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toEqual(
        expect.objectContaining({
          type: eventType,
          fileId,
          projectId,
          status: 'PENDING',
        }),
      );
    }
  });

  it('records one-shot file readiness in the quota transaction', async () => {
    const fileId = randomUUID();
    const quotas = app.get(QuotasRepository);
    await quotas.reserve({
      id: fileId,
      projectId,
      storageKey: randomUUID(),
      originalName: 'one-shot.pdf',
      contentType: 'application/pdf',
      reservationBytes: 1n,
    });
    await quotas.finalize(fileId, 1n, 'a'.repeat(64), new Date());
    await quotas.finalize(fileId, 1n, 'a'.repeat(64), new Date());
    const deliveries = await app
      .get(PrismaService)
      .webhookDelivery.findMany({ where: { fileId } });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].type).toBe('file.ready');
  });

  it('retries a stable signed event ID, treats redirects as failures and records delivery', async () => {
    const configured = await request(app.getHttpServer())
      .post(endpoint())
      .set('Authorization', ownerAuth)
      .send({
        url: 'https://hooks.example.com/storage',
        events: ['file.ready'],
      })
      .expect(201);
    const secret = configured.body.data.secret as string;
    const prisma = app.get(PrismaService);
    const endpointRow = await prisma.webhookEndpoint.findUniqueOrThrow({
      where: { projectId },
    });
    const event = await prisma.webhookDelivery.create({
      data: {
        endpointId: endpointRow.id,
        endpointGeneration: endpointRow.generation,
        projectId,
        fileId: randomUUID(),
        type: 'file.ready',
      },
    });
    const send = vi.fn().mockResolvedValueOnce(302).mockResolvedValueOnce(200);
    const delivery = new WebhookDeliveryService(
      prisma,
      app.get(ConfigService),
      { send } as unknown as WebhookHttpSender,
    );
    expect(await delivery.runOnce()).toBe(true);
    const pending = await prisma.webhookDelivery.findUniqueOrThrow({
      where: { id: event.id },
    });
    expect(pending).toEqual(
      expect.objectContaining({
        status: 'PENDING',
        attempts: 1,
        lastHttpStatus: 302,
      }),
    );
    await prisma.webhookDelivery.update({
      where: { id: event.id },
      data: { nextAttemptAt: new Date(0) },
    });
    expect(await delivery.runOnce()).toBe(true);
    const delivered = await prisma.webhookDelivery.findUniqueOrThrow({
      where: { id: event.id },
    });
    expect(delivered).toEqual(
      expect.objectContaining({ status: 'DELIVERED', attempts: 2 }),
    );
    expect(send).toHaveBeenCalledTimes(2);
    const first = send.mock.calls[0] as [string, string, string, string];
    const second = send.mock.calls[1] as [string, string, string, string];
    expect(first[3]).toBe(event.id);
    expect(second[3]).toBe(event.id);
    expect(first[1]).toBe(second[1]);
    expect(first[2]).toBe(
      `sha256=${createHmac('sha256', secret).update(first[1]).digest('hex')}`,
    );
    expect(JSON.parse(first[1])).toEqual(
      expect.objectContaining({ id: event.id, type: 'file.ready', projectId }),
    );
  });

  it('rejects private DNS addresses at connection time, including after a public resolution', async () => {
    expect(isPublicWebhookAddress('8.8.8.8')).toBe(true);
    expect(isPublicWebhookAddress('127.0.0.1')).toBe(false);
    expect(isPublicWebhookAddress('169.254.169.254')).toBe(false);
    expect(isPublicWebhookAddress('::1')).toBe(false);
    const addresses = ['8.8.8.8', '10.0.0.1'];
    const resolver = ((
      _host: string,
      _options: object,
      callback: (error: null, address: string, family: number) => void,
    ) => {
      callback(null, addresses.shift()!, 4);
    }) as typeof import('node:dns').lookup;
    const guarded = createSafeWebhookLookup(resolver);
    const first = await new Promise<Error | null>((resolve) =>
      guarded('hooks.example.com', {}, (error) => resolve(error)),
    );
    const rebound = await new Promise<Error | null>((resolve) =>
      guarded('hooks.example.com', {}, (error) => resolve(error)),
    );
    expect(first).toBeNull();
    expect(rebound).toBeInstanceOf(Error);
  });

  it('stops after five failed deliveries and cancels pending events on revoke', async () => {
    await request(app.getHttpServer())
      .post(endpoint())
      .set('Authorization', ownerAuth)
      .send({
        url: 'https://hooks.example.com/storage',
        events: ['file.ready'],
      })
      .expect(201);
    const prisma = app.get(PrismaService);
    const endpointRow = await prisma.webhookEndpoint.findUniqueOrThrow({
      where: { projectId },
    });
    const createEvent = () =>
      prisma.webhookDelivery.create({
        data: {
          endpointId: endpointRow.id,
          endpointGeneration: endpointRow.generation,
          projectId,
          fileId: randomUUID(),
          type: 'file.ready',
        },
      });
    const failed = await createEvent();
    const send = vi.fn().mockResolvedValue(500);
    const delivery = new WebhookDeliveryService(
      prisma,
      app.get(ConfigService),
      { send } as unknown as WebhookHttpSender,
    );
    for (let attempt = 1; attempt <= 5; attempt++) {
      await prisma.webhookDelivery.update({
        where: { id: failed.id },
        data: { nextAttemptAt: new Date(0) },
      });
      expect(await delivery.runOnce()).toBe(true);
    }
    expect(
      await prisma.webhookDelivery.findUniqueOrThrow({
        where: { id: failed.id },
      }),
    ).toEqual(expect.objectContaining({ status: 'DEAD', attempts: 5 }));
    const pending = await createEvent();
    await request(app.getHttpServer())
      .delete(endpoint())
      .set('Authorization', ownerAuth)
      .expect(204);
    expect(
      await prisma.webhookDelivery.findUniqueOrThrow({
        where: { id: pending.id },
      }),
    ).toEqual(expect.objectContaining({ status: 'CANCELLED', attempts: 0 }));
  });
});
