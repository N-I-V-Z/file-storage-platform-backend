import type { ExecutionContext } from '@nestjs/common';
import { vi } from 'vitest';
import type { ApiKeysService } from '../api-keys/api-keys.service.js';
import type { JwtAuthGuard } from '../auth/auth.guard.js';
import type { ProjectsService } from '../projects/projects.service.js';
import {
  FileDeleteGuard,
  type FileDeleteRequest,
} from './file-delete.guard.js';

const projectId = 'e012d5ed-0009-4696-9ee8-32e173125356';
const contextFor = (request: FileDeleteRequest) =>
  ({ switchToHttp: () => ({ getRequest: () => request }) }) as ExecutionContext;

describe('FileDeleteGuard', () => {
  it('requires a separate delete scope for API keys and records the key actor', async () => {
    const verifyWithKeyId = vi.fn().mockResolvedValue({ keyId: 'key-id' });
    const projectsGet = vi.fn();
    const guard = new FileDeleteGuard(
      {} as JwtAuthGuard,
      { verifyWithKeyId } as unknown as ApiKeysService,
      { get: projectsGet } as unknown as ProjectsService,
    );
    const request = {
      params: { projectId },
      headers: { authorization: 'ApiKey secret' },
    } as unknown as FileDeleteRequest;

    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    expect(verifyWithKeyId).toHaveBeenCalledWith(
      'secret',
      projectId,
      'files:delete',
    );
    expect(request.auditActor).toEqual({
      actorType: 'API_KEY',
      actorId: 'key-id',
    });
    expect(projectsGet).not.toHaveBeenCalled();
  });

  it('keeps owner JWT authorization for dashboard deletes', async () => {
    const authenticate = vi.fn().mockImplementation((request) => {
      request.authPrincipal = { userId: 'owner-id' };
    });
    const projectsGet = vi.fn().mockResolvedValue({ id: projectId });
    const guard = new FileDeleteGuard(
      { authenticate } as unknown as JwtAuthGuard,
      {} as ApiKeysService,
      { get: projectsGet } as unknown as ProjectsService,
    );
    const request = {
      params: { projectId },
      headers: { authorization: 'Bearer token' },
    } as unknown as FileDeleteRequest;

    await expect(guard.canActivate(contextFor(request))).resolves.toBe(true);
    expect(projectsGet).toHaveBeenCalledWith('owner-id', projectId);
    expect(request.auditActor).toEqual({
      actorType: 'USER',
      actorId: 'owner-id',
    });
  });
});
