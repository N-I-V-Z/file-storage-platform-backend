import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

export function pendingMigrations(names, rows) {
  if (rows.some((row) => !row.finished_at && !row.rolled_back_at)) {
    throw new Error(
      'Database contains a failed migration; resolve it before deployment',
    );
  }
  const available = new Set(names);
  if (
    rows.some(
      (row) =>
        row.finished_at &&
        !row.rolled_back_at &&
        !available.has(row.migration_name),
    )
  ) {
    throw new Error('Database has an applied migration not present in image');
  }
  const successful = new Set(
    rows
      .filter((row) => row.finished_at && !row.rolled_back_at)
      .map((row) => row.migration_name),
  );
  return names.filter((name) => !successful.has(name));
}

export async function runPreflight({
  backupId,
  allowUnbackedMigrations = false,
  loadNames,
  loadRows,
}) {
  let names;
  let rows;
  try {
    [names, rows] = await Promise.all([loadNames(), loadRows()]);
    if (names.length === 0) throw new Error('No migrations in image');
  } catch {
    throw new Error('Migration preflight could not read migration state');
  }
  const pending = pendingMigrations(names, rows);
  if (
    pending.length > 0 &&
    !allowUnbackedMigrations &&
    !/^[a-zA-Z0-9._-]+$/.test(backupId ?? '')
  ) {
    throw new Error('Pending migration requires a verified backup ID');
  }
  return pending;
}

async function imageMigrationNames() {
  const entries = await readdir(
    new URL('../prisma/migrations/', import.meta.url),
    {
      withFileTypes: true,
    },
  );
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

async function databaseMigrationRows() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('Database unavailable');
  const client = new pg.Client({ connectionString });
  try {
    await client.connect();
    const result = await client.query(
      'SELECT migration_name, finished_at, rolled_back_at FROM public._prisma_migrations',
    );
    return result.rows;
  } catch (error) {
    // A fresh database has no Prisma migration table yet.
    if (error?.code === '42P01') return [];
    throw error;
  } finally {
    await client.end().catch(() => undefined);
  }
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  try {
    const allowUnbackedMigrations =
      process.env.FSP_ALLOW_UNBACKED_MIGRATIONS === 'true';
    const pending = await runPreflight({
      backupId: process.env.FSP_BACKUP_ID,
      allowUnbackedMigrations,
      loadNames: imageMigrationNames,
      loadRows: databaseMigrationRows,
    });
    process.stdout.write(
      pending.length === 0
        ? 'Migration preflight: no pending migrations\n'
        : allowUnbackedMigrations
          ? `Migration preflight: ${pending.length} pending migration(s); proceeding without backup by operator policy\n`
          : `Migration preflight: ${pending.length} pending migration(s); backup ID supplied\n`,
    );
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
