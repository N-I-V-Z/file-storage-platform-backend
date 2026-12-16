import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseOptions, runProbe } from './ingress-session-probe.mjs';

const env = {
  PROBE_ACK: 'disposable-project',
  FILE_STORAGE_API_BASE_URL: 'https://4000-example.instabox.tech/api/v1',
  FILE_STORAGE_PROJECT_ID: '00000000-0000-4000-8000-000000000001',
  FILE_STORAGE_API_KEY: 'test-key',
};

void test('part probe requires a disposable project and public HTTPS API URL', () => {
  assert.equal(parseOptions(env).base, env.FILE_STORAGE_API_BASE_URL);
  assert.throws(() => parseOptions({ ...env, PROBE_ACK: '' }), /PROBE_ACK/);
  assert.throws(
    () =>
      parseOptions({
        ...env,
        FILE_STORAGE_API_BASE_URL: 'http://localhost:4000/api/v1',
      }),
    /HTTPS/,
  );
  assert.throws(
    () => parseOptions({ ...env, FILE_STORAGE_PROJECT_ID: 'invalid' }),
    /project/,
  );
  assert.throws(
    () => parseOptions({ ...env, FILE_STORAGE_API_KEY: '' }),
    /API_KEY/,
  );
});

void test('probe sends one exact 4 MiB raw part and cancels without printing a key', async () => {
  const calls = [];
  const sessionId = '00000000-0000-4000-8000-000000000002';
  const fetcher = async (url, init) => {
    calls.push({ url, init });
    if (init.method === 'POST')
      return new Response(JSON.stringify({ data: { id: sessionId } }), {
        status: 201,
      });
    if (init.method === 'PUT')
      return new Response(null, {
        status: 204,
        headers: { 'Upload-Offset': '4194304', 'X-Request-Id': 'probe-id' },
      });
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    throw new Error('Unexpected request');
  };
  const result = await runProbe(parseOptions(env), fetcher);
  assert.deepEqual(result, {
    phase: 'part',
    status: 204,
    code: null,
    requestId: 'probe-id',
    uploadOffset: '4194304',
    durationMs: result.durationMs,
    bytes: 4_194_304,
  });
  assert.equal(calls.length, 3);
  assert.equal(calls[1].init.body.length, 4_194_304);
  assert.equal(calls[1].init.headers['Content-Length'], '4194304');
  assert.equal(
    JSON.stringify(result).includes(env.FILE_STORAGE_API_KEY),
    false,
  );
});
