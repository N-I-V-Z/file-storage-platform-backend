import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const MAX_BYTES = 512 * 1024 * 1024;
const MIME = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.zip': 'application/zip',
};

export function parseOptions(args, env = process.env) {
  if (env.LOAD_ACK !== 'disposable-project')
    throw new Error('Set LOAD_ACK=disposable-project for a test-only project');
  if (!env.LOAD_EMAIL || !env.LOAD_PASSWORD)
    throw new Error('LOAD_EMAIL and LOAD_PASSWORD are required');
  const [originInput, projectId, filePath, concurrencyInput = '1'] = args;
  if (!originInput || !projectId || !filePath)
    throw new Error(
      'Usage: pnpm ops:ingress <api-origin> <project-id> <sample-file> [concurrency]',
    );
  const origin = new URL(originInput);
  if (
    origin.protocol !== 'https:' ||
    origin.origin !== originInput ||
    origin.username ||
    origin.password
  )
    throw new Error('API origin must be a public HTTPS origin');
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      projectId,
    )
  )
    throw new Error('Project ID must be a UUID');
  const concurrency = Number(concurrencyInput);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 2)
    throw new Error('Concurrency must be 1 or 2');
  const extension = extname(filePath).toLowerCase();
  const contentType = MIME[extension];
  if (!contentType)
    throw new Error('Use a valid PDF, PNG, JPEG, WebP, MP4 or ZIP sample');
  return {
    origin: origin.origin,
    projectId,
    filePath,
    extension,
    contentType,
    concurrency,
    email: env.LOAD_EMAIL,
    password: env.LOAD_PASSWORD,
  };
}

export function multipartStream(filePath, extension, contentType, size) {
  const boundary = `fsp-probe-${randomBytes(12).toString('hex')}`;
  const opening = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="probe${extension}"\r\nContent-Type: ${contentType}\r\n\r\n`,
  );
  const closing = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body = Readable.from(
    (async function* () {
      yield opening;
      for await (const chunk of createReadStream(filePath, {
        highWaterMark: 64 * 1024,
      }))
        yield chunk;
      yield closing;
    })(),
  );
  return {
    body,
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(opening.length + size + closing.length),
    },
  };
}

async function errorCode(response) {
  try {
    const data = await response.json();
    return typeof data?.error?.code === 'string' ? data.error.code : null;
  } catch {
    return null;
  }
}

export async function runProbe(options, fetcher = fetch) {
  const info = await stat(options.filePath);
  if (!info.isFile() || info.size < 1 || info.size > MAX_BYTES)
    throw new Error('Sample must be a file between 1 byte and 512 MiB');
  const api = `${options.origin}/api/v1`;
  const login = await fetcher(`${api}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: options.email, password: options.password }),
  });
  if (login.status !== 200)
    throw new Error(`Login failed with HTTP ${login.status}`);
  const token = (await login.json()).data?.accessToken;
  if (typeof token !== 'string' || !token)
    throw new Error('Login response is invalid');
  const authorization = { Authorization: `Bearer ${token}` };
  return Promise.all(
    Array.from({ length: options.concurrency }, async (_, index) => {
      const { body, headers } = multipartStream(
        options.filePath,
        options.extension,
        options.contentType,
        info.size,
      );
      let fileId;
      let result;
      const start = performance.now();
      try {
        const response = await fetcher(
          `${api}/projects/${options.projectId}/files`,
          {
            method: 'POST',
            headers: { ...authorization, ...headers },
            body,
            duplex: 'half',
          },
        );
        const durationMs = Math.round(performance.now() - start);
        const responseMetadata = {
          requestId: response.headers.get('x-request-id'),
          server: response.headers.get('server'),
          contentType: response.headers.get('content-type'),
        };
        if (response.status !== 201) {
          result = {
            upload: index + 1,
            status: response.status,
            code: await errorCode(response),
            durationMs,
            ...responseMetadata,
          };
        } else {
          const data = await response.json();
          fileId = data.data?.id;
          if (typeof fileId !== 'string')
            throw new Error('Upload returned no file ID');
          result = {
            upload: index + 1,
            status: 201,
            durationMs,
            ...responseMetadata,
          };
        }
      } catch (error) {
        result = {
          upload: index + 1,
          status: null,
          error: error instanceof Error ? error.name : 'UnknownError',
          durationMs: Math.round(performance.now() - start),
        };
      } finally {
        body.destroy();
      }
      if (fileId) {
        try {
          const fileUrl = `${api}/projects/${options.projectId}/files/${fileId}`;
          const trash = await fetcher(fileUrl, {
            method: 'DELETE',
            headers: authorization,
          });
          if (trash.status !== 204)
            throw new Error(`Cleanup trash failed: HTTP ${trash.status}`);
          const purge = await fetcher(
            `${api}/projects/${options.projectId}/trash/${fileId}`,
            { method: 'DELETE', headers: authorization },
          );
          if (purge.status !== 204)
            throw new Error(`Cleanup purge failed: HTTP ${purge.status}`);
        } catch (error) {
          result.cleanupError =
            error instanceof Error ? error.message : 'Cleanup failed';
        }
      }
      return result;
    }),
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const options = parseOptions(process.argv.slice(2));
    runProbe(options)
      .then((results) => {
        process.stdout.write(JSON.stringify(results, null, 2) + '\n');
        if (
          results.some((result) => result.status !== 201 || result.cleanupError)
        )
          process.exitCode = 1;
      })
      .catch((error) => {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
      });
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
