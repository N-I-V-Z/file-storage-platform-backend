import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const PART_BYTES = 4_194_304;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseOptions(env = process.env) {
  if (env.PROBE_ACK !== 'disposable-project')
    throw new Error('Set PROBE_ACK=disposable-project for a test-only project');
  const base = env.FILE_STORAGE_API_BASE_URL?.replace(/\/$/, '');
  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    /* Report the same validation error below. */
  }
  if (
    !base ||
    parsed?.protocol !== 'https:' ||
    parsed.pathname !== '/api/v1' ||
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password
  )
    throw new Error(
      'FILE_STORAGE_API_BASE_URL must be a public HTTPS URL ending /api/v1',
    );
  if (!UUID.test(env.FILE_STORAGE_PROJECT_ID ?? ''))
    throw new Error('FILE_STORAGE_PROJECT_ID must be a project UUID');
  if (!env.FILE_STORAGE_API_KEY)
    throw new Error('FILE_STORAGE_API_KEY is required');
  return {
    base,
    projectId: env.FILE_STORAGE_PROJECT_ID,
    key: env.FILE_STORAGE_API_KEY,
  };
}

async function responseCode(response) {
  try {
    const body = await response.clone().json();
    return typeof body?.error?.code === 'string' ? body.error.code : null;
  } catch {
    return null;
  }
}

async function cancel(fetcher, url, authorization) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetcher(url, {
        method: 'DELETE',
        headers: authorization,
        signal: AbortSignal.timeout(10_000),
      });
      if (
        response.status === 204 ||
        response.status === 404 ||
        response.status === 410
      )
        return response.status;
      if (response.status !== 409) return response.status;
    } catch {
      /* A later attempt may succeed after the upload request ends. */
    }
    await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
  }
  return null;
}

export async function runProbe(options, fetcher = fetch) {
  const url = `${options.base}/projects/${options.projectId}/upload-sessions`;
  const authorization = { Authorization: `ApiKey ${options.key}` };
  let sessionUrl;
  const start = performance.now();
  try {
    const created = await fetcher(url, {
      method: 'POST',
      headers: { ...authorization, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        originalName: 'ingress-probe.pdf',
        contentType: 'application/pdf',
        sizeBytes: PART_BYTES,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (created.status !== 201)
      return {
        phase: 'create',
        status: created.status,
        code: await responseCode(created),
        requestId: created.headers.get('x-request-id'),
        durationMs: Math.round(performance.now() - start),
      };
    const body = await created.json();
    const sessionId = body?.data?.id;
    if (typeof sessionId !== 'string' || !UUID.test(sessionId))
      throw new Error('Create response has no valid session ID');
    sessionUrl = `${url}/${sessionId}`;
    const bytes = Buffer.alloc(PART_BYTES);
    bytes.write('%PDF-1.7\n', 0);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const partStart = performance.now();
    const result = await fetcher(`${sessionUrl}/parts/0`, {
      method: 'PUT',
      headers: {
        ...authorization,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(PART_BYTES),
        'X-Content-SHA256': sha256,
      },
      body: bytes,
      signal: AbortSignal.timeout(30_000),
    });
    return {
      phase: 'part',
      status: result.status,
      code: result.status === 204 ? null : await responseCode(result),
      requestId: result.headers.get('x-request-id'),
      uploadOffset: result.headers.get('upload-offset'),
      durationMs: Math.round(performance.now() - partStart),
      bytes: PART_BYTES,
    };
  } catch (error) {
    return {
      phase: sessionUrl ? 'part' : 'create',
      status: null,
      error: error instanceof Error ? error.name : 'UnknownError',
      durationMs: Math.round(performance.now() - start),
    };
  } finally {
    if (sessionUrl) {
      const status = await cancel(fetcher, sessionUrl, authorization);
      if (status !== 204 && status !== 404 && status !== 410)
        process.stderr.write(
          `Probe session ${sessionUrl.split('/').at(-1)} cleanup needs review (HTTP ${status ?? 'unavailable'}).\n`,
        );
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const result = await runProbe(parseOptions());
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.status !== 204 || result.uploadOffset !== String(PART_BYTES))
    process.exitCode = 1;
}
