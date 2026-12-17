# Completion webhooks

Webhook delivery is optional. The project owner configures one public HTTPS
endpoint and selects `file.ready`, `upload.failed`, or both. API keys cannot
manage webhook settings. The secret is returned only when configuring the
endpoint; rotating the endpoint issues a new secret and cancels queued events
from the old generation. Keep `WEBHOOK_ENCRYPTION_KEY` stable in the API and
worker; losing it makes existing secrets undecryptable.

The worker signs the exact UTF-8 JSON bytes using HMAC-SHA256 with the issued
secret. `X-FSP-Signature` is `sha256=<lowercase-hex>`, and
`X-FSP-Event-Id` matches the body `id`. Verify the signature on raw bytes,
compare in constant time, then deduplicate by event ID before side effects.
The payload contains `id`, `type`, `occurredAt`, `projectId`, `fileId` and,
for session uploads, `uploadSessionId`. It contains no file name, path, key or
token. For `upload.failed`, use the session status API to read `failureCode`.

Return any `2xx` promptly. Network errors, a 5-second timeout and non-2xx
responses retry after 1 minute, 5 minutes, 30 minutes and 2 hours, with a
maximum of five attempts. Redirects are not followed. After exhaustion the
delivery is `DEAD`; the dashboard shows its event ID, attempt count and last
HTTP status. Event delivery is at least once: a worker may send the same event
again after a crash or lease expiry. Keep session polling for reconciliation.

For operations, check `docker compose ... ps webhook-worker`, then inspect
`docker compose ... logs webhook-worker` for `webhook_delivery_failed` with an
event ID. The worker records neither destination URL nor secret in logs. An
unhealthy worker does not stop the API; fix its configuration or egress and
restart it. Outbound delivery currently requires an IPv4 public DNS result on
HTTPS port 443. The worker rejects private/reserved addresses at connection
time and never follows redirects.
