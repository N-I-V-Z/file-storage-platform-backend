import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import type { ValidatedEnvironment } from '../../config/env.validation.js';

/** PostgreSQL advisory locks coordinate file I/O across the API and worker processes. */
@Injectable()
export class UploadSessionLockService implements OnModuleDestroy {
  private readonly pool: Pool;

  constructor(config: ConfigService<ValidatedEnvironment, true>) {
    this.pool = new Pool({
      connectionString: config.getOrThrow('databaseUrl'),
      max: 4,
    });
  }

  async tryRun<T>(
    sessionId: string,
    action: () => Promise<T>,
  ): Promise<{ acquired: true; result: T } | { acquired: false }> {
    return this.execute(sessionId, action, false);
  }

  async run<T>(sessionId: string, action: () => Promise<T>): Promise<T> {
    const result = await this.execute(sessionId, action, true);
    if (!result.acquired)
      throw new Error('Upload session lock was not acquired');
    return result.result;
  }

  private async execute<T>(
    sessionId: string,
    action: () => Promise<T>,
    wait: boolean,
  ): Promise<{ acquired: true; result: T } | { acquired: false }> {
    const client = await this.pool.connect();
    let acquired = false;
    try {
      const response = await client.query<{ locked: boolean }>(
        wait
          ? 'SELECT pg_advisory_lock(hashtextextended($1, 20261211))'
          : 'SELECT pg_try_advisory_lock(hashtextextended($1, 20261211)) AS locked',
        [sessionId],
      );
      acquired = wait || response.rows[0]?.locked === true;
      if (!acquired) return { acquired: false };
      return { acquired: true, result: await action() };
    } finally {
      let destroy = false;
      if (acquired) {
        try {
          await client.query(
            'SELECT pg_advisory_unlock(hashtextextended($1, 20261211))',
            [sessionId],
          );
        } catch {
          // Closing the connection releases its advisory lock even when unlock fails.
          destroy = true;
        }
      }
      client.release(destroy);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}
