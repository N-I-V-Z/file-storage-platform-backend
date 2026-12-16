import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { configureHttp } from '../src/config/configure-http.js';
import { PrismaService } from '../src/infrastructure/database/prisma.service.js';

describe('API key activity and revocation (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let projectId: string;
  let otherProjectId: string;
  let ownerAuth: string;
  const email = `key-activity-${randomUUID()}@example.com`;

  async function issue(scopes: string[] = ['projects:read']) {
    const response = await request(app.getHttpServer())
      .post(`/api/v1/projects/${projectId}/api-keys`)
      .set('Authorization', ownerAuth)
      .send({ name: `Key ${randomUUID()}`, scopes })
      .expect(201);
    return {
      id: response.body.data.id as string,
      token: response.body.data.token as string,
    };
  }

  function access(project: string, token: string) {
    return request(app.getHttpServer())
      .get(`/api/v1/projects/${project}/key-access`)
      .set('Authorization', `ApiKey ${token}`);
  }

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideGuard(ThrottlerGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    configureHttp(app, app.get(ConfigService));
    await app.init();
    prisma = app.get(PrismaService);
    await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({ email, password: 'long-test-password' })
      .expect(201);
    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password: 'long-test-password' })
      .expect(200);
    ownerAuth = `Bearer ${login.body.data.accessToken as string}`;
    const project = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Authorization', ownerAuth)
      .send({ name: 'Key activity fixture' })
      .expect(201);
    projectId = project.body.data.id as string;
    const other = await request(app.getHttpServer())
      .post('/api/v1/projects')
      .set('Authorization', ownerAuth)
      .send({ name: 'Other project fixture' })
      .expect(201);
    otherProjectId = other.body.data.id as string;
  });

  afterAll(async () => {
    if (!app) return;
    await prisma.apiKey.deleteMany({
      where: { projectId: { in: [projectId, otherProjectId] } },
    });
    await prisma.project.deleteMany({
      where: { id: { in: [projectId, otherProjectId] } },
    });
    await prisma.user.deleteMany({ where: { email } });
    await app.close();
  });

  it('rejects every request after revocation, including a concurrent burst', async () => {
    const key = await issue();
    await Promise.all(
      Array.from({ length: 8 }, () => access(projectId, key.token).expect(200)),
    );
    await request(app.getHttpServer())
      .delete(`/api/v1/projects/${projectId}/api-keys/${key.id}`)
      .set('Authorization', ownerAuth)
      .expect(204);
    await Promise.all(
      Array.from({ length: 8 }, () => access(projectId, key.token).expect(401)),
    );
  });

  it('rejects expiration, wrong project and missing scope', async () => {
    const key = await issue();
    await access(otherProjectId, key.token).expect(403);
    await prisma.apiKey.update({
      where: { id: key.id },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    await access(projectId, key.token).expect(401);
    const limited = await issue(['files:read']);
    await access(projectId, limited.token).expect(403);
  });

  it('measures a bounded authenticated request burst on disposable data', async () => {
    const key = await issue();
    const durations = [];
    for (let index = 0; index < 100; index += 1) {
      const started = performance.now();
      await access(projectId, key.token).expect(200);
      durations.push(performance.now() - started);
    }
    const sorted = durations.sort((a, b) => a - b);
    if (process.env.FILE_KEY_BENCHMARK_ACK === 'disposable-local-db') {
      process.stdout.write(
        `API key HTTP baseline: 100 requests, p50=${sorted[49].toFixed(1)}ms p95=${sorted[94].toFixed(1)}ms\n`,
      );
    }
    expect(sorted).toHaveLength(100);
  });
});
