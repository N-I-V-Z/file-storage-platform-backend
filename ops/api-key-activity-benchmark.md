# API key activity baseline

The API-key activity E2E creates disposable users, projects and keys, sends 100 sequential authenticated `key-access` requests, and deletes its fixtures. Run it against a local PostgreSQL instance to print p50/p95 HTTP latency:

```powershell
$env:FILE_KEY_BENCHMARK_ACK = 'disposable-local-db'
pnpm test:e2e -- test/api-key-activity.e2e-spec.ts
```

Baseline on 2026-12-16, local PostgreSQL 17.12: 100 successful requests, p50 11.5 ms, p95 14.2 ms. The current `touchIfActive()` performs an `UPDATE` for every successful request, so this sample produces 100 activity writes. A concurrent burst of eight requests also succeeds; every request after a completed revoke returns 401. The E2E additionally checks expiration, wrong project and missing scope.

This bounded local sample does not establish write contention or a production latency regression. Keep the authorization recheck and activity write as implemented for now. Before changing it, measure row-lock waits and p95 under representative concurrent traffic; a conditional update must still read the current key state from PostgreSQL on every request and reject immediately after revocation.
