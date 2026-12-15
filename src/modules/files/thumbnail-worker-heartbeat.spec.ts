import { describe, expect, it, vi } from 'vitest';
import {
  THUMBNAIL_WORKER_HEARTBEAT_KEY,
  isFreshHeartbeat,
  publishThumbnailHeartbeat,
} from './thumbnail-worker-heartbeat.js';

describe('thumbnail worker heartbeat', () => {
  it('accepts only timestamps no more than 45 seconds old', () => {
    const now = 1_000_000;
    expect(isFreshHeartbeat(null, now)).toBe(false);
    expect(isFreshHeartbeat('garbage', now)).toBe(false);
    expect(isFreshHeartbeat('999999.5', now)).toBe(false);
    expect(isFreshHeartbeat(String(now + 1), now)).toBe(false);
    expect(isFreshHeartbeat(String(now - 45_001), now)).toBe(false);
    expect(isFreshHeartbeat(String(now - 44_000), now)).toBe(true);
  });

  it('publishes only while the worker is running and unpaused', async () => {
    const set = vi.fn().mockResolvedValue('OK');
    const client = { set };
    await publishThumbnailHeartbeat(
      client,
      { isRunning: () => false, isPaused: () => false },
      1000,
    );
    await publishThumbnailHeartbeat(
      client,
      { isRunning: () => true, isPaused: () => true },
      1000,
    );
    expect(set).not.toHaveBeenCalled();
    await publishThumbnailHeartbeat(
      client,
      { isRunning: () => true, isPaused: () => false },
      1000,
    );
    expect(set).toHaveBeenCalledWith(THUMBNAIL_WORKER_HEARTBEAT_KEY, '1000', {
      EX: 90,
    });
  });
});
