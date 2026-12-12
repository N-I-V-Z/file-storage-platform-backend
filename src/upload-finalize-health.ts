import { createClient } from 'redis';
import { UPLOAD_FINALIZE_HEARTBEAT } from './modules/files/upload-finalize-queue.service.js';

const client = createClient({ url: process.env.REDIS_URL });
try {
  await client.connect();
  const heartbeat = await client.get(UPLOAD_FINALIZE_HEARTBEAT);
  if (!heartbeat) process.exitCode = 1;
} catch {
  process.exitCode = 1;
} finally {
  if (client.isOpen) await client.close();
}
