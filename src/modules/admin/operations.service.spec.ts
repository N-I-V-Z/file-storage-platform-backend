import { describe, expect, it, vi } from 'vitest';
import { OperationsService } from './operations.service.js';

function createService(heartbeat: string | null | Error) {
  const storage = {
    freeBytes: vi.fn().mockResolvedValue(1_000n),
    temporaryUsage: vi
      .fn()
      .mockResolvedValue({ bytes: 5n, files: 1, truncated: false }),
  };
  const redis = {
    get: vi
      .fn()
      .mockImplementation(() =>
        heartbeat instanceof Error
          ? Promise.reject(heartbeat)
          : Promise.resolve(heartbeat),
      ),
  };
  const files = {
    thumbnailCounts: vi
      .fn()
      .mockResolvedValue({ pendingOverFiveMinutes: 2, failed: 3 }),
  };
  const service = new OperationsService(
    storage as never,
    { getActiveUploads: () => 0 } as never,
    { getActiveDownloads: () => 0 } as never,
    { getOrThrow: () => 100 } as never,
    redis as never,
    files as never,
  );
  return { service, redis, files };
}

describe('operations thumbnail diagnostics', () => {
  it('reports a fresh worker and nonnegative backlog counts without file IDs', async () => {
    const { service } = createService(String(Date.now() - 1_000));
    const snapshot = await service.snapshot();
    expect(snapshot).toMatchObject({
      thumbnailWorker: 'up',
      thumbnailPendingOverFiveMinutes: 2,
      thumbnailFailed: 3,
    });
    expect(JSON.stringify(snapshot)).not.toContain('fileId');
  });

  it('reports down for stale heartbeat and unknown for Redis failure', async () => {
    expect((await createService('1').service.snapshot()).thumbnailWorker).toBe(
      'down',
    );
    expect(
      (await createService(new Error('offline')).service.snapshot())
        .thumbnailWorker,
    ).toBe('unknown');
  });
});
