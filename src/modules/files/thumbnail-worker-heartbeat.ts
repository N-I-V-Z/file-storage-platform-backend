export const THUMBNAIL_WORKER_HEARTBEAT_KEY = 'fsp:thumbnail-worker:heartbeat';

export function isFreshHeartbeat(raw: string | null, nowMs: number): boolean {
  if (!raw || !/^\d+$/.test(raw)) return false;
  const sentAt = Number(raw);
  const age = nowMs - sentAt;
  return Number.isSafeInteger(sentAt) && age >= 0 && age <= 45_000;
}

export async function publishThumbnailHeartbeat(
  client: {
    set(key: string, value: string, options: { EX: number }): Promise<unknown>;
  },
  worker: { isRunning(): boolean; isPaused(): boolean },
  nowMs: number,
): Promise<void> {
  if (!worker.isRunning() || worker.isPaused()) return;
  await client.set(THUMBNAIL_WORKER_HEARTBEAT_KEY, String(nowMs), { EX: 90 });
}
