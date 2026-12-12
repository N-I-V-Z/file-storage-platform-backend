# File upload API

All paths below start with `/api/v1/projects/{projectId}`. A third-party server sends `Authorization: ApiKey <key>` with `files:write`; the project owner may use a Bearer token from the dashboard. Keep API keys out of browsers, URLs and logs. Application JSON responses use `{ "success": true, "data": ..., "timestamp": "..." }`; failures use `success: false`, `error.code`, `error.message` and `X-Request-Id`. The outer InstaBox HTTPS gateway may return an error before the application sees the request, without this envelope or request ID.

## Choose a protocol

| Protocol | Request body | Limit on InstaBox Free | Completion |
| --- | --- | --- | --- |
| `POST /files` | One multipart request, exactly one `file` part | Configure `MAX_UPLOAD_BYTES=31457280` (30 MiB), leaving room under the 32 MiB public request limit | `201` READY metadata after validation and malware scan |
| Upload session | JSON create, raw binary PUT requests of at most 4 MiB | `MAX_RESUMABLE_UPLOAD_BYTES=536870912` (512 MiB) total | `202` PROCESSING, then poll until READY or FAILED |

Supported MIME/signature pairs: PNG, JPEG, WebP, PDF, MP4 and ZIP. Filename is 1–255 UTF-8 bytes, without path separators or control characters. The server generates the file ID and private storage key. An optional existing folder name must match a folder in the project; no endpoint creates it implicitly. Uploading, failed and unscanned files are never downloadable.

### One-shot multipart

```bash
curl -i -X POST "$FILE_STORAGE_API_BASE_URL/projects/$FILE_STORAGE_PROJECT_ID/files" \
  -H "Authorization: ApiKey $FILE_STORAGE_API_KEY" \
  -H "X-Folder-Name: images" \
  -F "file=@./example.pdf"
```

Omit `X-Folder-Name` for an unclassified file. Percent-encode Unicode folder names with `encodeURIComponent`. `X-Content-SHA256` is optional, but when present must be 64 lowercase hex characters for the whole file. Do not manually set multipart `Content-Type` or boundary. The 201 `data` includes `id`, `projectId`, nullable `folderId`, `originalName`, `contentType`, `sizeBytes`, `sha256`, `status: "ready"` and `createdAt`.

## Resumable session contract

The key that creates a session must also query, upload, complete and cancel it; another key for the same project cannot take over. A session reserves its declared size against quota at creation and accepts one in-flight part at a time. The upload window is 24 hours. Processing has a separate 30-minute deadline. Up to 8 active sessions per project and 32 globally are allowed. The configured `MAX_CONCURRENT_UPLOADS` capacity covers both one-shot streams and part PUTs.

| Method and path | Request | Success | Common errors |
| --- | --- | --- | --- |
| `POST /upload-sessions` | JSON `{originalName, contentType, sizeBytes, folderName?}` | `201` session view with `id`, `fileId`, `state: uploading`, `offsetBytes: 0`, `partSizeBytes: 4194304`, `expiresAt`, `parts: []` | 400, 401, 403, 404 folder, 413 size/quota, 429 capacity, 507 disk |
| `GET /upload-sessions/{sessionId}` | No body | `200` session view with `offsetBytes`, `parts[{number,sizeBytes,sha256}]`; `file` when READY, `failureCode` when FAILED | 401, 403, 404, 410 expired |
| `PUT /upload-sessions/{sessionId}/parts/{number}` | Raw `application/octet-stream`; exact `Content-Length`; `X-Content-SHA256` for this part | `204` no body, `Upload-Offset` is next byte | 400, 401, 403, 404, 409 offset/checksum, 413, 429, 507 |
| `POST /upload-sessions/{sessionId}/complete` | JSON `{}` or `{sha256:"<whole-file-64-hex>"}` | `202` `{id,state:"processing"}` and `Retry-After: 2`; already READY returns `200` file metadata | 400, 401, 403, 404, 409 incomplete, 503 worker/queue |
| `DELETE /upload-sessions/{sessionId}` | No body | `204` for UPLOADING or already CANCELLED | 401, 403, 404, 409 in-flight/processing/ready |

Each non-final part is exactly 4,194,304 bytes; the final part contains 1–4,194,304 bytes. Numbers start at zero and must be sent in order. A 50 MiB file uses twelve 4 MiB parts and one 2 MiB part, numbered 0–12. A 512 MiB file uses 128 parts. `Content-Length` must equal the part size; do not use request `Transfer-Encoding: chunked`. Each part's SHA-256 must match its raw body. Repeating an acknowledged part with the same bytes is safe. If the 204 response is lost, GET the session and compare `offsetBytes` and the recorded part hash before advancing. On 409, read the session again; do not blindly increment a local counter.

After all parts are acknowledged, call complete. A lost completion response is resolved by GET: `processing` means poll after `Retry-After`, `ready` includes stable file metadata, `failed` includes `failureCode`. Repeating completion while processing is safe. A 410 `UPLOAD_SESSION_EXPIRED` means the upload window ended; start a new session. A canceled or failed session retains a short tombstone for a clear response. `DELETE` only cancels an unfinished UPLOADING session. Use the `files:delete` file/trash routes to remove an already READY file.

For a FAILED session, report the session ID, `failureCode` and UTC time to the storage operator; the session ID correlates all asynchronous worker attempts. The `X-Request-Id` on GET identifies only that HTTP status read, not the earlier worker job. Scanner failures may report `SCAN_SIZE_LIMIT_EXCEEDED`, `SCAN_TIMEOUT` or `SCANNER_UNAVAILABLE`; storage failures may report `STORAGE_OUT_OF_SPACE`, `STORAGE_UNAVAILABLE` or `TEMPORARY_FILE_MISSING`. An unclassified worker error reports `FINALIZER_FAILED`; the operator can inspect the retained queue job by session ID. A FAILED session is not downloadable, even if a file ID was reserved during creation.

```bash
curl -i -X POST "$FILE_STORAGE_API_BASE_URL/projects/$FILE_STORAGE_PROJECT_ID/upload-sessions" \
  -H "Authorization: ApiKey $FILE_STORAGE_API_KEY" \
  -H "Content-Type: application/json" \
  --data '{"originalName":"archive.zip","contentType":"application/zip","sizeBytes":52428800}'

head -c 4194304 ./archive.zip > ./part-0.bin
PART_SHA256="$(sha256sum ./part-0.bin | cut -d ' ' -f 1)"
curl -i -X PUT "$FILE_STORAGE_API_BASE_URL/projects/$FILE_STORAGE_PROJECT_ID/upload-sessions/$FILE_STORAGE_SESSION_ID/parts/0" \
  -H "Authorization: ApiKey $FILE_STORAGE_API_KEY" \
  -H "Content-Type: application/octet-stream" \
  -H "X-Content-SHA256: $PART_SHA256" \
  --data-binary @./part-0.bin
```

In Node.js, use `fs.createReadStream(path, {start, end})` and set `Content-Length` to the exact part size; hash that same byte range with `createHash('sha256')` before PUT. After a transport error, GET the session and compare the server part hash before retrying. In C#, set `ByteArrayContent` or bounded `StreamContent`, `ContentLength`, `Content-Type: application/octet-stream`, and `X-Content-SHA256`; use `HttpCompletionOption.ResponseHeadersRead` and inspect `Upload-Offset` after 204. Both clients should poll GET after 202 with bounded backoff and stop on READY/FAILED.

This Node.js example uploads a 50 MiB ZIP, recovers an ambiguous part response via GET and waits for the READY file. Run it on your application server with the three `FILE_STORAGE_*` variables and `node upload.mjs ./archive.zip`; do not put the API key in frontend code.

```js
import { open, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const [path] = process.argv.slice(2);
const { FILE_STORAGE_API_BASE_URL: base, FILE_STORAGE_PROJECT_ID: project,
  FILE_STORAGE_API_KEY: key } = process.env;
if (!path || !base || !project || !key) throw new Error('Missing file or configuration');
const size = (await stat(path)).size;
const url = `${base}/projects/${project}/upload-sessions`;
const headers = { Authorization: `ApiKey ${key}` };
async function json(path, init = {}) {
  const response = await fetch(path, { ...init, headers: { ...headers, ...init.headers } });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.success !== true) throw new Error(`HTTP ${response.status}: ${body?.error?.code ?? 'UNKNOWN'}`);
  return { response, data: body.data };
}
const name = path.split(/[\\/]/).at(-1);
const created = await json(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ originalName: name, contentType: 'application/zip', sizeBytes: size }) });
const sessionUrl = `${url}/${created.data.id}`;
let state = created.data;
const source = await open(path, 'r');
try {
  while (state.offsetBytes < size) {
    const offset = state.offsetBytes;
    const length = Math.min(state.partSizeBytes, size - offset);
    const bytes = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await source.read(bytes, filled, length - filled, offset + filled);
      if (!bytesRead) throw new Error('File changed while uploading');
      filled += bytesRead;
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const number = Math.floor(offset / state.partSizeBytes);
    try {
      const response = await fetch(`${sessionUrl}/parts/${number}`, { method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/octet-stream',
          'Content-Length': String(length), 'X-Content-SHA256': sha256 }, body: bytes });
      if (response.status !== 204) throw new Error(`Part HTTP ${response.status}`);
      const next = Number(response.headers.get('Upload-Offset'));
      if (next !== offset + length) throw new Error('Unexpected Upload-Offset');
      state.offsetBytes = next;
    } catch (error) {
      state = (await json(sessionUrl)).data;
      const saved = state.parts.find((part) => part.number === number);
      if (state.offsetBytes === offset + length && saved?.sha256 === sha256) continue;
      if (state.offsetBytes !== offset) throw new Error('Server offset differs from local file');
      throw error; // retry this same offset with bounded backoff in production
    }
  }
} finally { await source.close(); }
let completion;
try { completion = await json(`${sessionUrl}/complete`, { method: 'POST',
  headers: { 'Content-Type': 'application/json' }, body: '{}' }); }
catch { completion = { data: (await json(sessionUrl)).data }; }
if (completion.data.status === 'ready') { console.log(completion.data.id); process.exit(0); }
for (let attempt = 0; attempt < 90; attempt++) {
  await new Promise((resolve) => setTimeout(resolve, attempt === 0
    ? Number(completion.response?.headers.get('Retry-After') ?? 2) * 1000 : 2000));
  state = (await json(sessionUrl)).data;
  if (state.state === 'ready' && state.file) { console.log(state.file.id); process.exit(0); }
  if (state.state === 'failed') throw new Error(`Upload failed: ${state.failureCode}`);
}
throw new Error('Finalization still pending; poll this session later');
```

## Resource limits and operations

`MIN_DISK_FREE_BYTES` reserves physical headroom. `UPLOAD_TIMEOUT_MS` applies to an individual request, so an application can resume a large file after a connection loss. Permanent failures release quota and remove temporary bytes. A dedicated `upload-finalize-worker` verifies full size and optional full SHA-256, checks file signature, scans with ClamAV, promotes the object, finalizes quota/audit and schedules thumbnail work. The API refuses completion with 503 while this worker is unavailable. The session GET endpoint exposes a stable failure code when processing fails permanently.

Rate limits are 20/minute for create, complete and cancel; 60/minute for session GET; 120/minute for part PUT. Application 400 means malformed input or checksum, 401/403 auth/scope, 404 missing session/folder, 409 conflicting state or offset, 413 size/quota, 429 rate/capacity, 503 worker/scanner/storage unavailable, and 507 low disk. Do not assume a 502 without `X-Request-Id` came from the application; correlate gateway logs and the client trace.

### Public HTTPS probe before rollout

Copy `ops/ingress-session-probe.mjs` to the **chat server**, then run it there with Node.js 22 and a disposable project/API key. Supply `FILE_STORAGE_API_BASE_URL` (the public HTTPS URL ending `/api/v1`), `FILE_STORAGE_PROJECT_ID`, `FILE_STORAGE_API_KEY`, and `PROBE_ACK=disposable-project` through its private environment. The script creates a session, sends one 4 MiB part, prints only status/duration/request ID/offset, and tries to cancel the session. A successful probe reports `status: 204` and `uploadOffset: "4194304"`. Do not send the key or environment file back to the storage team. If this probe fails through InstaBox HTTPS, do not release the 4 MiB client yet; investigate the gateway and revise part size/protocol.
