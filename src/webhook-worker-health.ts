import { readFile } from 'node:fs/promises';
import { WEBHOOK_HEARTBEAT } from './modules/webhooks/webhook-worker.service.js';

try {
  const updatedAt = Number(await readFile(WEBHOOK_HEARTBEAT, 'utf8'));
  if (!Number.isFinite(updatedAt) || Date.now() - updatedAt > 20_000)
    process.exitCode = 1;
} catch {
  process.exitCode = 1;
}
