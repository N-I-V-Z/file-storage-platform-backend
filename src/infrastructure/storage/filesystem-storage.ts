import { createReadStream, createWriteStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  open,
  opendir,
  readFile,
  rename,
  statfs,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { StorageAdapter } from './storage-adapter.js';
import type { Readable } from 'node:stream';

const STORAGE_DIRECTORIES = [
  'objects',
  'temporary',
  'quarantine',
  'processing',
  'thumbnail-cache',
] as const;
const FILE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class FilesystemStorage implements StorageAdapter {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  async onModuleInit(): Promise<void> {
    await this.init();
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await this.requireDirectory(this.root);
    for (const name of STORAGE_DIRECTORIES) {
      const path = join(this.root, name);
      await mkdir(path, { recursive: true, mode: 0o700 });
      await this.requireDirectory(path);
    }
  }

  createTemporary(id: string) {
    return createWriteStream(this.temporaryPath(id), {
      flags: 'wx',
      mode: 0o600,
    });
  }

  openTemporary(id: string) {
    return createReadStream(this.temporaryPath(id), {
      highWaterMark: 64 * 1024,
    });
  }

  async writeTemporaryPart(
    id: string,
    offset: number,
    source: Readable,
    signal: AbortSignal,
  ): Promise<{ bytesWritten: number; sha256: string }> {
    const path = this.temporaryPath(id);
    let handle;
    try {
      handle = await open(path, 'r+');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || offset !== 0)
        throw error;
      handle = await open(path, 'wx+', 0o600);
    }
    const hash = createHash('sha256');
    let written = 0;
    try {
      const stats = await handle.stat();
      if (!stats.isFile() || stats.size < offset)
        throw new Error('Temporary upload offset is missing');
      await handle.truncate(offset);
      for await (const chunk of source) {
        if (signal.aborted) throw signal.reason ?? new Error('Upload aborted');
        const bytes = Buffer.from(chunk);
        if (written + bytes.length > 4_194_304)
          throw new Error('Upload part exceeds 4 MiB');
        hash.update(bytes);
        let cursor = 0;
        while (cursor < bytes.length) {
          const result = await handle.write(
            bytes,
            cursor,
            bytes.length - cursor,
            offset + written + cursor,
          );
          if (result.bytesWritten === 0)
            throw new Error('Temporary upload write stalled');
          cursor += result.bytesWritten;
        }
        written += bytes.length;
      }
      if (signal.aborted) throw signal.reason ?? new Error('Upload aborted');
      await handle.sync();
      return { bytesWritten: written, sha256: hash.digest('hex') };
    } finally {
      await handle.close();
    }
  }

  objectPath(id: string): string {
    this.requireId(id);
    return join(this.root, 'objects', id.slice(0, 2), id);
  }

  openObject(id: string) {
    return open(this.objectPath(id), 'r');
  }

  async promote(id: string): Promise<void> {
    const objectPath = this.objectPath(id);
    const shard = join(this.root, 'objects', id.slice(0, 2));
    await mkdir(shard, { recursive: true, mode: 0o700 });
    await this.requireDirectory(shard);
    await rename(this.temporaryPath(id), objectPath);
  }

  async remove(id: string): Promise<void> {
    await Promise.all([
      this.unlinkIfExists(this.temporaryPath(id)),
      this.unlinkIfExists(this.objectPath(id)),
    ]);
  }

  async freeBytes(): Promise<bigint> {
    const stats = await statfs(this.root);
    return BigInt(stats.bavail) * BigInt(stats.bsize);
  }

  async readThumbnail(id: string): Promise<Buffer | null> {
    try {
      const path = this.thumbnailPath(id);
      const stats = await lstat(path);
      if (!stats.isFile() || stats.isSymbolicLink()) return null;
      return await readFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async writeThumbnail(id: string, bytes: Buffer): Promise<void> {
    const destination = this.thumbnailPath(id);
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
      await rename(temporary, destination);
    } finally {
      await this.unlinkIfExists(temporary);
    }
  }

  removeThumbnail(id: string): Promise<void> {
    return this.unlinkIfExists(this.thumbnailPath(id));
  }

  async thumbnailUsage(): Promise<{
    bytes: number;
    entries: { id: string; size: number; modifiedAt: number }[];
  }> {
    const entries: { id: string; size: number; modifiedAt: number }[] = [];
    let bytes = 0;
    const directory = await opendir(join(this.root, 'thumbnail-cache'));
    for await (const entry of directory) {
      if (entry.name.endsWith('.tmp')) {
        const temporary = join(this.root, 'thumbnail-cache', entry.name);
        const stats = await lstat(temporary);
        if (
          stats.isFile() &&
          !stats.isSymbolicLink() &&
          stats.mtimeMs < Date.now() - 60 * 60_000
        ) {
          await this.unlinkIfExists(temporary);
        }
        continue;
      }
      const id = entry.name.replace(/\.v1\.webp$/, '');
      if (!FILE_ID.test(id) || !entry.name.endsWith('.v1.webp')) continue;
      const stats = await lstat(this.thumbnailPath(id));
      if (!stats.isFile() || stats.isSymbolicLink()) continue;
      bytes += stats.size;
      entries.push({ id, size: stats.size, modifiedAt: stats.mtimeMs });
    }
    return {
      bytes,
      entries: entries.sort((a, b) => a.modifiedAt - b.modifiedAt),
    };
  }

  private thumbnailPath(id: string): string {
    this.requireId(id);
    return join(this.root, 'thumbnail-cache', `${id}.v1.webp`);
  }

  async temporaryUsage(maxEntries = 10_000): Promise<{
    bytes: bigint;
    files: number;
    truncated: boolean;
  }> {
    let bytes = 0n;
    let files = 0;
    let scannedEntries = 0;
    let truncated = false;
    const directory = await opendir(join(this.root, 'temporary'));
    for await (const entry of directory) {
      if (scannedEntries >= maxEntries) {
        truncated = true;
        break;
      }
      scannedEntries++;
      if (!entry.isFile()) continue;
      try {
        const file = await lstat(join(this.root, 'temporary', entry.name));
        if (file.isFile() && !file.isSymbolicLink()) {
          bytes += BigInt(file.size);
          files++;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return { bytes, files, truncated };
  }

  private temporaryPath(id: string): string {
    this.requireId(id);
    return join(this.root, 'temporary', id);
  }

  private requireId(id: string): void {
    if (!FILE_ID.test(id)) throw new Error('Invalid generated file ID');
  }

  private async requireDirectory(path: string): Promise<void> {
    const stats = await lstat(path);
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new Error('Storage path must be a real directory');
    }
  }

  private async unlinkIfExists(path: string): Promise<void> {
    try {
      await unlink(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}
