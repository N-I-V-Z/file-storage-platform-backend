import { Readable } from 'node:stream';
import type { ConfigService } from '@nestjs/config';
import type { ValidatedEnvironment } from '../../config/env.validation.js';
import type { StorageAdapter } from '../storage/storage-adapter.js';
import { scanWithClamd } from './clamd-client.js';
import { ClamdScanner } from './clamd-scanner.js';

vi.mock('./clamd-client.js', () => ({ scanWithClamd: vi.fn() }));

it('allows the session upload limit through malware scanning on InstaBox', async () => {
  const values = {
    clamdHost: '127.0.0.1',
    clamdPort: 3310,
    scanTimeoutMs: 300_000,
    maxUploadBytes: 30 * 1024 * 1024,
    maxResumableUploadBytes: 512 * 1024 * 1024,
  };
  const config = {
    getOrThrow: (name: keyof typeof values) => values[name],
  } as ConfigService<ValidatedEnvironment, true>;
  const storage = {
    openTemporary: () => Readable.from([]),
  } as unknown as StorageAdapter;
  vi.mocked(scanWithClamd).mockResolvedValue('clean');

  const scanner = new ClamdScanner(config, storage);
  await scanner.scan('temporary-object', new AbortController().signal);

  expect(scanWithClamd).toHaveBeenCalledWith(
    expect.objectContaining({ maxBytes: 512 * 1024 * 1024 }),
  );
});
