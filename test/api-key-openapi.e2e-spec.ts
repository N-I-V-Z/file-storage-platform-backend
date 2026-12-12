import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { configureHttp } from '../src/config/configure-http.js';
import { ClamdProbe } from '../src/infrastructure/scanner/clamd-probe.js';
import { UploadReconciler } from '../src/modules/files/upload-reconciler.js';
import { FileTrashReconciler } from '../src/modules/files/file-trash-reconciler.js';
import { AuditReconciler } from '../src/modules/audit/audit-reconciler.js';

type Operation = {
  security?: Record<string, string[]>[];
  'x-required-scope'?: string;
  requestBody?: { content?: Record<string, unknown> };
  responses: Record<string, { content?: Record<string, unknown> }>;
};

describe('API key OpenAPI contract (e2e)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ClamdProbe)
      .useValue({ ping: vi.fn().mockResolvedValue(undefined) })
      .overrideProvider(UploadReconciler)
      .useValue({})
      .overrideProvider(FileTrashReconciler)
      .useValue({})
      .overrideProvider(AuditReconciler)
      .useValue({})
      .compile();
    app = module.createNestApplication();
    configureHttp(app, app.get(ConfigService));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('describes the API-key integration operations and their wire responses', async () => {
    const { body } = await request(app.getHttpServer())
      .get('/api/docs-json')
      .expect(200);
    expect(body.components?.securitySchemes?.ProjectApiKey).toMatchObject({
      type: 'apiKey',
      in: 'header',
      name: 'Authorization',
      description: 'Send Authorization: ApiKey <key>.',
    });

    const operations: [string, string, string, string[]][] = [
      [
        '/api/v1/projects/{projectId}/key-access',
        'get',
        'projects:read',
        ['200'],
      ],
      ['/api/v1/projects/{projectId}/files', 'post', 'files:write', ['201']],
      [
        '/api/v1/projects/{projectId}/upload-sessions',
        'post',
        'files:write',
        ['201'],
      ],
      [
        '/api/v1/projects/{projectId}/upload-sessions/{sessionId}',
        'get',
        'files:write',
        ['200'],
      ],
      [
        '/api/v1/projects/{projectId}/upload-sessions/{sessionId}/parts/{number}',
        'put',
        'files:write',
        ['204'],
      ],
      [
        '/api/v1/projects/{projectId}/upload-sessions/{sessionId}/complete',
        'post',
        'files:write',
        ['202', '200'],
      ],
      [
        '/api/v1/projects/{projectId}/upload-sessions/{sessionId}',
        'delete',
        'files:write',
        ['204'],
      ],
      [
        '/api/v1/projects/{projectId}/files/{fileId}',
        'delete',
        'files:delete',
        ['204'],
      ],
      [
        '/api/v1/projects/{projectId}/trash/{fileId}',
        'delete',
        'files:delete',
        ['204'],
      ],
      [
        '/api/v1/projects/{projectId}/files/{fileId}/download',
        'head',
        'files:read',
        ['200', '206', '304'],
      ],
      [
        '/api/v1/projects/{projectId}/files/{fileId}/download',
        'get',
        'files:read',
        ['200', '206', '304'],
      ],
      [
        '/api/v1/projects/{projectId}/files/{fileId}/thumbnail',
        'get',
        'files:read',
        ['200', '202', '304'],
      ],
    ];

    for (const [path, method, scope, statuses] of operations) {
      const pathOperations = body.paths[path] as
        Record<string, Operation> | undefined;
      const operation = pathOperations?.[method];
      expect(operation, `${method.toUpperCase()} ${path}`).toBeDefined();
      expect(operation?.security).toContainEqual({ ProjectApiKey: [] });
      expect(operation?.['x-required-scope']).toBe(scope);
      for (const status of ['401', '403', ...statuses]) {
        expect(
          operation?.responses[status],
          `${method} ${path}: ${status}`,
        ).toBeDefined();
      }
    }

    for (const path of [
      '/api/v1/projects/{projectId}/files/{fileId}',
      '/api/v1/projects/{projectId}/trash/{fileId}',
    ]) {
      expect(
        (body.paths[path].delete as Operation).responses['204'].content,
      ).toBeUndefined();
    }

    const upload = body.paths['/api/v1/projects/{projectId}/files']
      .post as Operation;
    expect(upload.requestBody?.content?.['multipart/form-data']).toBeDefined();
    const sessions = body.paths['/api/v1/projects/{projectId}/upload-sessions'];
    expect(
      (sessions.post as Operation).requestBody?.content?.['application/json'],
    ).toBeDefined();
    const part = body.paths[
      '/api/v1/projects/{projectId}/upload-sessions/{sessionId}/parts/{number}'
    ].put as Operation;
    expect(
      part.requestBody?.content?.['application/octet-stream'],
    ).toBeDefined();
    expect(part.responses['204'].content).toBeUndefined();
    const download = body.paths[
      '/api/v1/projects/{projectId}/files/{fileId}/download'
    ].get as Operation;
    expect(
      download.responses['200'].content?.['application/octet-stream'],
    ).toBeDefined();
    expect(
      download.responses['206'].content?.['application/octet-stream'],
    ).toBeDefined();
    const thumbnail = body.paths[
      '/api/v1/projects/{projectId}/files/{fileId}/thumbnail'
    ].get as Operation;
    expect(thumbnail.responses['200'].content?.['image/webp']).toBeDefined();
  });
});
