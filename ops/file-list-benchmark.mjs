import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

export function assertDisposableDatabase(databaseUrl, acknowledgement) {
  if (acknowledgement !== 'disposable-local-db') {
    throw new Error(
      'File-list benchmark requires an explicit disposable database acknowledgement',
    );
  }
  const parsed = new URL(databaseUrl);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) {
    throw new Error('File-list benchmark requires a local disposable database');
  }
}

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

function planNodes(node) {
  return [node['Node Type'], ...(node.Plans ?? []).flatMap(planNodes)];
}

const queries = [
  ['newest-page-1', 'ORDER BY created_at DESC, id DESC LIMIT 20 OFFSET 0', ''],
  [
    'newest-page-500',
    'ORDER BY created_at DESC, id DESC LIMIT 20 OFFSET 9980',
    '',
  ],
  [
    'root-page-1',
    'ORDER BY created_at DESC, id DESC LIMIT 20 OFFSET 0',
    'AND folder_id IS NULL',
  ],
  [
    'substring-page-1',
    'ORDER BY created_at DESC, id DESC LIMIT 20 OFFSET 0',
    "AND original_name ILIKE '%sample%'",
  ],
  [
    'substring-page-500',
    'ORDER BY created_at DESC, id DESC LIMIT 20 OFFSET 9980',
    "AND original_name ILIKE '%sample%'",
  ],
];

export async function benchmarkFileList(
  databaseUrl,
  acknowledgement,
  clientFactory = (config) => new pg.Client(config),
) {
  assertDisposableDatabase(databaseUrl, acknowledgement);
  const client = clientFactory({ connectionString: databaseUrl });
  const ownerId = randomUUID();
  const projectId = randomUUID();
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO users (id, email, password_hash, updated_at) VALUES ($1, $2, $3, now())',
      [ownerId, `benchmark-${ownerId}@example.invalid`, 'disposable-benchmark'],
    );
    await client.query(
      'INSERT INTO projects (id, owner_id, name, updated_at) VALUES ($1, $2, $3, now())',
      [projectId, ownerId, 'Disposable file list benchmark'],
    );
    await client.query(
      `INSERT INTO stored_files
        (id, project_id, storage_key, original_name, content_type, status,
         reservation_bytes, size_bytes, sha256, expires_at, created_at, updated_at)
       SELECT gen_random_uuid(), $1, gen_random_uuid(),
         'sample-' || lpad(n::text, 5, '0') || '.pdf', 'application/pdf', 'READY',
         100, 100, repeat('a', 64), now() + interval '1 day',
         now() - n * interval '1 second', now()
       FROM generate_series(1, 10020) AS n`,
      [projectId],
    );
    const version = await client.query('SHOW server_version');
    const results = [];
    for (const [name, ordering, filter] of queries) {
      const durations = [];
      let plan;
      for (let sample = 0; sample < 20; sample += 1) {
        const result = await client.query(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
           SELECT id, original_name FROM stored_files
           WHERE project_id = $1 AND status = 'READY' ${filter}
           ${ordering}`,
          [projectId],
        );
        plan = result.rows[0]['QUERY PLAN'][0];
        durations.push(plan['Execution Time']);
      }
      results.push({
        name,
        p50Ms: percentile(durations, 0.5),
        p95Ms: percentile(durations, 0.95),
        sharedHitBlocks: plan.Plan['Shared Hit Blocks'],
        sharedReadBlocks: plan.Plan['Shared Read Blocks'],
        nodes: planNodes(plan.Plan),
      });
    }
    return {
      postgresVersion: version.rows[0].server_version,
      fixtureRows: 10020,
      results,
    };
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const result = await benchmarkFileList(
      process.env.DATABASE_URL ?? '',
      process.env.FILE_LIST_BENCHMARK_ACK,
    );
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch {
    process.stderr.write(
      'File-list benchmark failed; inspect the local test database\n',
    );
    process.exitCode = 1;
  }
}
