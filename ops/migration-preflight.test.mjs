import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pendingMigrations, runPreflight } from './migration-preflight.mjs';

const migrations = [
  '20261119060758_init_auth',
  '20261211180000_resumable_upload_sessions',
];
const applied = [
  {
    migration_name: migrations[0],
    finished_at: new Date(),
    rolled_back_at: null,
  },
];

void test('no pending migrations permits automatic deployment', async () => {
  const result = await runPreflight({
    backupId: '',
    loadNames: async () => [migrations[0]],
    loadRows: async () => applied,
  });
  assert.deepEqual(result, []);
});

void test('a pending migration requires a verified backup ID', async () => {
  assert.deepEqual(pendingMigrations(migrations, applied), [migrations[1]]);
  await assert.rejects(
    runPreflight({
      backupId: '',
      loadNames: async () => migrations,
      loadRows: async () => applied,
    }),
    /verified backup ID/,
  );
  assert.deepEqual(
    await runPreflight({
      backupId: 'restore-drill-20261215',
      loadNames: async () => migrations,
      loadRows: async () => applied,
    }),
    [migrations[1]],
  );
});

void test('explicit unbacked migration opt-in permits pending migrations', async () => {
  assert.deepEqual(
    await runPreflight({
      backupId: '',
      allowUnbackedMigrations: true,
      loadNames: async () => migrations,
      loadRows: async () => applied,
    }),
    [migrations[1]],
  );
  await assert.rejects(
    runPreflight({
      backupId: '',
      allowUnbackedMigrations: false,
      loadNames: async () => migrations,
      loadRows: async () => applied,
    }),
    /verified backup ID/,
  );
});

void test('unbacked migration opt-in does not bypass failed migration checks', async () => {
  await assert.rejects(
    runPreflight({
      backupId: '',
      allowUnbackedMigrations: true,
      loadNames: async () => migrations,
      loadRows: async () => [
        ...applied,
        {
          migration_name: migrations[1],
          finished_at: null,
          rolled_back_at: null,
        },
      ],
    }),
    /failed migration/,
  );
});

void test('a failed migration row blocks deployment even with a backup ID', async () => {
  await assert.rejects(
    runPreflight({
      backupId: 'restore-drill-20261215',
      loadNames: async () => migrations,
      loadRows: async () => [
        ...applied,
        {
          migration_name: migrations[1],
          finished_at: null,
          rolled_back_at: null,
        },
      ],
    }),
    /failed migration/,
  );
});

void test('an image older than the applied database schema blocks deployment', async () => {
  await assert.rejects(
    runPreflight({
      backupId: 'restore-drill-20261215',
      loadNames: async () => [migrations[0]],
      loadRows: async () => [
        ...applied,
        {
          migration_name: migrations[1],
          finished_at: new Date(),
          rolled_back_at: null,
        },
      ],
    }),
    /not present in image/,
  );
});

void test('database failure blocks deployment and does not expose its error text', async () => {
  await assert.rejects(
    runPreflight({
      backupId: 'restore-drill-20261215',
      loadNames: async () => migrations,
      loadRows: async () => {
        throw new Error('postgresql://user:private-password@host/db');
      },
    }),
    (error) =>
      error.message === 'Migration preflight could not read migration state',
  );
});
