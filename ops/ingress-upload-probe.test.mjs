import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { multipartStream, parseOptions } from './ingress-upload-probe.mjs';

const projectId = 'e012d5ed-0009-4696-9ee8-32e173125356';
const env = {
  LOAD_ACK: 'disposable-project',
  LOAD_EMAIL: 'operator@example.com',
  LOAD_PASSWORD: 'test-password',
};

test('probe requires explicit disposable project and a public HTTPS origin', () => {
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

test('probe streams a complete multipart request with an exact length', async () => {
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
