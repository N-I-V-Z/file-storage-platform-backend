# File list query baseline

Run only against a disposable local PostgreSQL database. The benchmark inserts 10,020 READY file rows for a new project inside one transaction, runs each `EXPLAIN (ANALYZE, BUFFERS)` query 20 times, then rolls the transaction back. It prints no filenames, credentials, or production identifiers.

```powershell
$env:FILE_LIST_BENCHMARK_ACK = 'disposable-local-db'
pnpm ops:file-list-benchmark
```

Baseline on 2026-12-16: PostgreSQL 17.12, 10,020 fixture rows, 20 warm-cache runs per query. Times below are **SQL execution times**, excluding HTTP, Prisma serialization and network latency.

| Query | p50 | p95 | Plan nodes |
| --- | ---: | ---: | --- |
| Newest, page 1 | 6.6 ms | 13.4 ms | Limit → Sort → Index Scan |
| Newest, page 500 | 7.3 ms | 10.7 ms | Limit → Sort → Index Scan |
| Root folder, page 1 | 4.2 ms | 7.0 ms | Limit → Sort → Index Scan |
| Substring, page 1 | 10.8 ms | 21.8 ms | Limit → Sort → Index Scan |
| Substring, page 500 | 9.1 ms | 11.1 ms | Limit → Sort → Index Scan |

The existing `FilesRepository` already escapes literal `%`, `_` and `\` in substring search, orders by a stable `id` tie-breaker, and enforces page size ≤ 100. These sample timings do not justify a new composite or trigram index yet. Offset pagination can shift rows if new files arrive between two page requests; preserve its current contract and evaluate an additive cursor API if real projects grow enough to make deep pages slow. Repeat the benchmark with the same fixture and capture upload write cost before accepting any index migration.
