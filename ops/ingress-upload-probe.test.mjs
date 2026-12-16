import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  multipartStream,
  parseOptions,
  runProbe,
} from './ingress-upload-probe.mjs';

const projectId = 'e012d5ed-0009-4696-9ee8-32e173125356';
const env = {
  LOAD_ACK: 'disposable-project',
  LOAD_EMAIL: 'operator@example.com',
  LOAD_PASSWORD: 'test-password',
};

void test('probe requires explicit disposable project and a public HTTPS origin', () => {
  const args = ['https://example.com', projectId, 'sample.zip', '2'];
  assert.equal(parseOptions(args, env).concurrency, 2);
  assert.throws(() => parseOptions(args, { ...env, LOAD_ACK: '' }), /LOAD_ACK/);
  assert.throws(
    () => parseOptions(['http://example.com', ...args.slice(1)], env),
    /HTTPS/,
  );
  assert.throws(
    () => parseOptions([...args.slice(0, 3), '3'], env),
    /Concurrency/,
  );
});

void test('probe streams a complete multipart request with an exact length', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fsp-ingress-'));
  try {
    const path = join(directory, 'sample.zip');
    const sample = Buffer.from('PK\x03\x04sample');
    await writeFile(path, sample);
    const { body, headers } = multipartStream(
      path,
      '.zip',
      'application/zip',
      sample.length,
    );
    const chunks = [];
    for await (const chunk of body) chunks.push(chunk);
    const multipart = Buffer.concat(chunks);
    assert.equal(multipart.length, Number(headers['Content-Length']));
    assert.match(multipart.toString(), /name="file"; filename="probe.zip"/);
    assert.equal(multipart.includes(sample), true);
    assert.match(multipart.toString(), /--\r\n$/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test('probe reports gateway response metadata without exposing credentials', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fsp-ingress-'));
  try {
    const filePath = join(directory, 'sample.zip');
    await writeFile(filePath, Buffer.from('PK\x03\x04sample'));
    const options = parseOptions(
      ['https://api.example.com', projectId, filePath],
      env,
    );
    let calls = 0;
    const fetcher = async (_url, request) => {
      calls++;
      if (calls === 1) {
        return new Response(
          JSON.stringify({ data: { accessToken: 'secret' } }),
          {
            status: 200,
          },
        );
      }
      assert.equal(request.headers.Authorization, 'Bearer secret');
      return new Response('Bad Gateway', {
        status: 502,
        headers: {
          'x-request-id': 'gateway-test-id',
          server: 'gateway-test',
          'content-type': 'text/plain',
        },
      });
    };
    const [result] = await runProbe(options, fetcher);
    assert.equal(result.status, 502);
    assert.equal(result.requestId, 'gateway-test-id');
    assert.equal(result.server, 'gateway-test');
    assert.equal(result.contentType, 'text/plain');
    assert.equal(JSON.stringify(result).includes('secret'), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
