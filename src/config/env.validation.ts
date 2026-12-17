import { resolve } from 'node:path';

type EnvironmentSource = Record<string, string | undefined>;

export interface ValidatedEnvironment {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  host: '127.0.0.1' | '0.0.0.0';
  databaseUrl: string;
  redisUrl: string;
  storageRoot: string;
  maxUploadBytes: number;
  maxResumableUploadBytes: number;
  projectQuotaBytes: number;
  minDiskFreeBytes: number;
  maxConcurrentUploads: number;
  uploadTimeoutMs: number;
  maxConcurrentDownloads: number;
  downloadTimeoutMs: number;
  thumbnailCacheMaxBytes: number;
  clamdHost: string;
  clamdPort: number;
  scanTimeoutMs: number;
  corsOrigins: string[];
  jwtAccessSecret: string;
  jwtRefreshSecret: string;
  webhookEncryptionKey: string | null;
}

function required(source: EnvironmentSource, name: string): string {
  const value = source[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function authenticationSecret(source: EnvironmentSource, name: string): string {
  const value = required(source, name);
  if (value.length < 32 || value.startsWith('replace-with-')) {
    throw new Error(
      `${name} must be a generated secret of at least 32 characters`,
    );
  }
  return value;
}

function connectionUrl(
  source: EnvironmentSource,
  name: string,
  protocols: string[],
): string {
  const value = required(source, name);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
  if (!protocols.includes(url.protocol) || !url.hostname) {
    throw new Error(`${name} has an invalid protocol or host`);
  }
  return value;
}

function integerLimit(
  source: EnvironmentSource,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const raw = source[name] ?? String(fallback);
  const value = Number(raw);
  if (
    !/^\d+$/.test(raw) ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new Error(
      `${name} must be an integer between ${minimum} and ${maximum}`,
    );
  }
  return value;
}

export function validateEnvironment(
  source: EnvironmentSource,
): ValidatedEnvironment {
  const jwtAccessSecret = authenticationSecret(source, 'JWT_ACCESS_SECRET');
  const jwtRefreshSecret = authenticationSecret(source, 'JWT_REFRESH_SECRET');
  const webhookEncryptionKey = source.WEBHOOK_ENCRYPTION_KEY?.trim() || null;
  if (webhookEncryptionKey && !/^[a-fA-F0-9]{64}$/.test(webhookEncryptionKey)) {
    throw new Error('WEBHOOK_ENCRYPTION_KEY must be 64 hexadecimal characters');
  }
  if (jwtAccessSecret === jwtRefreshSecret) {
    throw new Error('JWT_REFRESH_SECRET must differ from JWT_ACCESS_SECRET');
  }
  const nodeEnv = source.NODE_ENV || 'development';
  if (!['development', 'test', 'production'].includes(nodeEnv)) {
    throw new Error('NODE_ENV must be development, test, or production');
  }

  const portValue = source.PORT || '4000';
  const port = Number(portValue);
  if (!/^\d+$/.test(portValue) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  const host =
    source.HOST ?? (nodeEnv === 'production' ? '127.0.0.1' : '0.0.0.0');
  if (host !== '127.0.0.1' && host !== '0.0.0.0')
    throw new Error('HOST must be 127.0.0.1 or 0.0.0.0');

  const maxUploadBytes = integerLimit(
    source,
    'MAX_UPLOAD_BYTES',
    512 * 1024 * 1024,
    1,
    512 * 1024 * 1024,
  );
  const maxResumableUploadBytes = integerLimit(
    source,
    'MAX_RESUMABLE_UPLOAD_BYTES',
    512 * 1024 * 1024,
    1,
    512 * 1024 * 1024,
  );
  const clamdHost = (source.CLAMD_HOST ?? '127.0.0.1').trim();
  if (!/^[a-zA-Z0-9.-]+$/.test(clamdHost)) {
    throw new Error('CLAMD_HOST must be a hostname or IPv4 address');
  }
  const clamdPort = integerLimit(source, 'CLAMD_PORT', 3310, 1, 65535);
  const scanTimeoutMs = integerLimit(
    source,
    'SCAN_TIMEOUT_MS',
    300_000,
    1000,
    900_000,
  );
  const projectQuotaBytes = integerLimit(
    source,
    'PROJECT_QUOTA_BYTES',
    10 * 1024 * 1024 * 1024,
    Math.max(maxUploadBytes, maxResumableUploadBytes),
    Number.MAX_SAFE_INTEGER,
  );
  const minDiskFreeBytes = integerLimit(
    source,
    'MIN_DISK_FREE_BYTES',
    1024 * 1024 * 1024,
    0,
    Number.MAX_SAFE_INTEGER,
  );
  const maxConcurrentUploads = integerLimit(
    source,
    'MAX_CONCURRENT_UPLOADS',
    4,
    1,
    64,
  );
  const uploadTimeoutMs = integerLimit(
    source,
    'UPLOAD_TIMEOUT_MS',
    600_000,
    1000,
    3_600_000,
  );
  const maxConcurrentDownloads = integerLimit(
    source,
    'MAX_CONCURRENT_DOWNLOADS',
    16,
    1,
    256,
  );
  const downloadTimeoutMs = integerLimit(
    source,
    'DOWNLOAD_TIMEOUT_MS',
    600_000,
    1000,
    3_600_000,
  );
  const thumbnailCacheMaxBytes = integerLimit(
    source,
    'THUMBNAIL_CACHE_MAX_BYTES',
    512 * 1024 * 1024,
    1024 * 1024,
    Number.MAX_SAFE_INTEGER,
  );

  const corsOrigins = required(source, 'CORS_ORIGINS')
    .split(',')
    .map((origin) => origin.trim());
  for (const origin of corsOrigins) {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      throw new Error('CORS_ORIGINS must contain HTTP origins');
    }
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.origin !== origin ||
      url.username ||
      url.password
    ) {
      throw new Error('CORS_ORIGINS must contain HTTP origins');
    }
    if (nodeEnv === 'production' && url.protocol !== 'https:')
      throw new Error('CORS_ORIGINS must use HTTPS in production');
  }

  return {
    nodeEnv: nodeEnv as ValidatedEnvironment['nodeEnv'],
    port,
    host,
    databaseUrl: connectionUrl(source, 'DATABASE_URL', [
      'postgres:',
      'postgresql:',
    ]),
    redisUrl: connectionUrl(source, 'REDIS_URL', ['redis:', 'rediss:']),
    storageRoot: resolve(required(source, 'STORAGE_ROOT')),
    maxUploadBytes,
    maxResumableUploadBytes,
    projectQuotaBytes,
    minDiskFreeBytes,
    maxConcurrentUploads,
    uploadTimeoutMs,
    maxConcurrentDownloads,
    downloadTimeoutMs,
    thumbnailCacheMaxBytes,
    clamdHost,
    clamdPort,
    scanTimeoutMs,
    corsOrigins,
    jwtAccessSecret,
    jwtRefreshSecret,
    webhookEncryptionKey,
  };
}
