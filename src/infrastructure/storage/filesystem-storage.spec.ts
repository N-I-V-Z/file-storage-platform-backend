import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { FilesystemStorage } from './filesystem-storage.js';

describe('FilesystemStorage', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'fsp-storage-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('creates private directories and promotes only generated IDs', async () => {
    const storage = new FilesystemStorage(root);
    await storage.init();
    expect((await readdir(root)).sort()).toEqual([
      'objects',
      'processing',
      'quarantine',
      'temporary',
      'thumbnail-cache',
    ]);
    const id = randomUUID();
    await pipeline(Readable.from(['file bytes']), storage.createTemporary(id));
    const temporary = storage.openTemporary(id);
    const chunks: Buffer[] = [];
    for await (const chunk of temporary) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe('file bytes');
    await storage.promote(id);
    expect(await readFile(storage.objectPath(id), 'utf8')).toBe('file bytes');
    const handle = await storage.openObject(id);
    expect((await handle.stat()).size).toBe(10);
    await handle.close();
    await storage.remove(id);
    expect(await readdir(join(root, 'temporary'))).toEqual([]);
    expect(() => storage.objectPath('../escape')).toThrow();
  });

  // Junction creation can hang inside the restricted Windows test sandbox; Linux CI exercises this check.
  it.skipIf(process.platform === 'win32')(
    'rejects a symlinked storage directory',
    async () => {
      const target = join(root, 'outside');
      await mkdir(target);
      await symlink(target, join(root, 'temporary'), 'junction');
      await expect(new FilesystemStorage(root).init()).rejects.toThrow();
    },
  );

  it('reports temporary file count and bytes without reading file contents', async () => {
    const storage = new FilesystemStorage(root);
    await storage.init();
    await writeFile(join(root, 'temporary', randomUUID()), '12345');
    await writeFile(join(root, 'temporary', randomUUID()), 'abc');
    expect(await storage.temporaryUsage()).toEqual({
      bytes: 8n,
      files: 2,
      truncated: false,
    });
    expect(await storage.temporaryUsage(1)).toMatchObject({
      files: 1,
      truncated: true,
    });
  });

  it('truncates an unacknowledged tail before retry and flushes ordered parts', async () => {
    const storage = new FilesystemStorage(root);
    await storage.init();
    const id = randomUUID();
    const broken = Readable.from(
      (async function* () {
        yield Buffer.from('partial');
        throw new Error('socket closed');
      })(),
    );
    await expect(
      storage.writeTemporaryPart(id, 0, broken, new AbortController().signal),
    ).rejects.toThrow('socket closed');
    const first = await storage.writeTemporaryPart(
      id,
      0,
      Readable.from([Buffer.from('good')]),
      new AbortController().signal,
    );
    expect(first).toEqual({
      bytesWritten: 4,
      sha256: createHash('sha256').update('good').digest('hex'),
    });
    await storage.writeTemporaryPart(
      id,
      4,
      Readable.from([Buffer.from('end')]),
      new AbortController().signal,
    );
    const chunks: Buffer[] = [];
    for await (const chunk of storage.openTemporary(id))
      chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe('goodend');
  });
});
