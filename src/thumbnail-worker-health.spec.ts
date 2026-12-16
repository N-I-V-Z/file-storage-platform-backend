import { describe, expect, it, vi } from 'vitest';
import { checkThumbnailWorkerHealth } from './thumbnail-worker-health.js';

describe('thumbnail health probe', () => {
  it('returns false for stale heartbeat and closes the connection', async () => {
    const client = {
      connect: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue('1000'),
      close: vi.fn().mockResolvedValue(undefined),
      isOpen: true,
    };
    expect(await checkThumbnailWorkerHealth(client, 50_000)).toBe(false);
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('returns false on Redis failure without leaking the error', async () => {
    const client = {
      connect: vi.fn().mockRejectedValue(new Error('redis secret')),
      get: vi.fn(),
      close: vi.fn(),
      isOpen: false,
    };
    expect(await checkThumbnailWorkerHealth(client, 1000)).toBe(false);
    expect(client.get).not.toHaveBeenCalled();
  });
});
