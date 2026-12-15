import { createClient } from 'redis';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateEnvironment } from './config/env.validation.js';
import {
  THUMBNAIL_WORKER_HEARTBEAT_KEY,
  isFreshHeartbeat,
} from './modules/files/thumbnail-worker-heartbeat.js';

interface HeartbeatClient {
  connect(): Promise<unknown>;
  get(key: string): Promise<string | null>;
  close(): Promise<unknown>;
  isOpen: boolean;
}

export async function checkThumbnailWorkerHealth(
  client: HeartbeatClient,
  nowMs = Date.now(),
): Promise<boolean> {
  try {
    await client.connect();
    return isFreshHeartbeat(
      await client.get(THUMBNAIL_WORKER_HEARTBEAT_KEY),
      nowMs,
    );
  } catch {
    return false;
  } finally {
    if (client.isOpen) await client.close().catch(() => undefined);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const config = validateEnvironment(process.env);
    const client = createClient({
      url: config.redisUrl,
      socket: { connectTimeout: 2000, reconnectStrategy: false },
    });
    client.on('error', () => undefined);
    if (!(await checkThumbnailWorkerHealth(client))) process.exitCode = 1;
  } catch {
    process.exitCode = 1;
  }
}
