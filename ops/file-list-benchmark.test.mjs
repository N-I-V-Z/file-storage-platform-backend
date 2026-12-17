import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertDisposableDatabase } from './file-list-benchmark.mjs';

void test('file-list benchmark refuses a remote production database', () => {
  assert.throws(
    () =>
      assertDisposableDatabase(
        'postgresql://user:secret@database.example/files',
        'disposable-local-db',
      ),
    /local disposable/,
  );
  assert.doesNotThrow(() =>
    assertDisposableDatabase(
      'postgresql://user:secret@127.0.0.1:5432/files',
      'disposable-local-db',
    ),
  );
  assert.throws(
    () =>
      assertDisposableDatabase('postgresql://user:secret@127.0.0.1:5432/files'),
    /acknowledgement/,
  );
});
