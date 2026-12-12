import type { ReadStream, WriteStream } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import type { Readable } from 'node:stream';

export const STORAGE_ADAPTER = Symbol('STORAGE_ADAPTER');

export interface StorageAdapter {
  init(): Promise<void>;
  createTemporary(id: string): WriteStream;
  openTemporary(id: string): ReadStream;
  writeTemporaryPart(
    id: string,
    offset: number,
    source: Readable,
    signal: AbortSignal,
  ): Promise<{ bytesWritten: number; sha256: string }>;
  objectPath(id: string): string;
  openObject(id: string): Promise<FileHandle>;
  promote(id: string): Promise<void>;
  remove(id: string): Promise<void>;
  freeBytes(): Promise<bigint>;
  temporaryUsage(): Promise<{
    bytes: bigint;
    files: number;
    truncated: boolean;
  }>;
  readThumbnail(id: string): Promise<Buffer | null>;
  writeThumbnail(id: string, bytes: Buffer): Promise<void>;
  removeThumbnail(id: string): Promise<void>;
  thumbnailUsage(): Promise<{
    bytes: number;
    entries: { id: string; size: number; modifiedAt: number }[];
  }>;
}
