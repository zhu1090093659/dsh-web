# Agent Note: SFTP bounded transfer concurrency and parallel directory uploads

Status: implemented

## Problem

`DEFAULTS.sftpConcurrency` was `8`, overriding ssh2's own default window of 64 while `sftp.ts` only passed `{ concurrency, step }` to `fastPut`/`fastGet` (32 KiB `chunkSize` left to ssh2 default). On RTT-bound links (5-20 ms) a 16 MiB transfer cannot fill its bandwidth-delay product with 8 in-flight 32 KiB chunks (256 KiB window), and directory uploads looped `for (const rel of files) await fastPut(...)` strictly serially. Directory `mkdir` deduplication used a `Set` of already-created paths, which is unsafe once multiple uploads run concurrently because two files in the same directory both pass the `Set.has` check before either `mkdir` finishes. Additionally `fastGet` repeated an internal `fstat` even though `download` had already called `sftp.stat` for size/directory/maxBytes checks.

## Decision

`DEFAULTS.sftpConcurrency` is now `64` (ssh2 default chunk size 32 KiB, peak in-flight chunk buffer roughly 64 x 32 KiB ≈ 2 MiB per transfer). `sftp.ts` normalizes `engine.opts.sftpConcurrency` to an integer clamped to `1..256` (non-finite values map to `64`), preserving explicit small values such as `1`. Recursive directory uploads run through an exported bounded mapper `mapWithConcurrency(files, 4, ...)` with an index cursor: results are written to `results[index]` so returned byte totals and per-file outcome ordering match input order regardless of completion order. On failure the first original `Error` is recorded, workers stop pulling new items, and all already-started workers settle before rejecting so there are no unhandled rejections or premature channel closes with transfers in flight.

Directory deduplication uses a `Map<string, Promise<void>>` (parent directories ensured before children via memoized ancestor chains, keeping the `stat` fast path and unchanged `sftp.mkdir` arguments). Concurrent callers for the same directory share the exact same Promise; on rejection the cache entry is deleted only if `map.get(dir) === pending` so a later retry is not stuck on a cached rejection. Downloads pass the already-stat'd `stat.size` as `fastGet` `options.fileSize` (no extra `stat` added), so ssh2 `fastXfer` skips its internal `fstat` when `fileSize > 0` (empty 0-byte files still take ssh2's internal stat because ssh2 checks `> 0`).

## Testing

`tests/sftp-parallel-pbt.spec.ts` tests the real `sftp.ts` functions against a controllable in-memory fake `sftp` transport (measuring observed in-flight concurrency, not wall clock): 32-file uploads peak at exactly 4 concurrent `fastPut` calls with shuffled completion order yet identical output order, shared single `mkdir` per directory, `forAll` (`runs = 120`) random tree equivalence, failure on file 5 stopping new tasks while draining started ones and rejecting with the original `Error` without unhandled rejections, `mkdir` failure retry after cache eviction, and `fileSize`/`concurrency`/clamp forwarding. Existing `engine.test.ts` (real local sshd transfers, including explicit `concurrency = 1`), `connection-pool.test.ts` and service suites pass.

`benchmarks/ssh/perf-sftp.mjs` drives the real `sftp.ts` pools on a deterministic discrete-event virtual RTT clock after asserting byte/directory/return equivalence, `fstat` count `1 -> 0` and concurrency cap `<= 4`. It reports 16 MiB put `5.00x` (5 ms and 20 ms RTT), 16 MiB get `6.18x` (`fstat` eliminated), and 32-file directory upload `2.95x`, with full numbers in [benchmarks/ssh/README.md](../../../../../../benchmarks/ssh/README.md).

## Alternatives considered

Raising file-level directory upload parallelism to 16 or 64 was rejected: combining high per-file chunk windows with many parallel files multiplies socket window pressure and sshd channel/buffer contention for little extra gain over 4 concurrent files.

Using an unbounded `Promise.all(files.map(...))` was rejected: large directories would open hundreds of concurrent `fastPut` streams and exhaust channel or memory limits.

Passing `fileSize` by adding an extra `stat` on code paths that had not already stat'd was rejected: it would trade one `fstat` RTT for one `stat` RTT with zero net gain.

## Consequences

Large SFTP transfers over high-RTT links move more data per round trip (up to ~5x-6x throughput in the virtual RTT model) and multi-file directory uploads overlap up to 4 files while issuing one `mkdir` per directory. Memory overhead per active transfer is bounded to roughly 2 MiB of chunks. Parallel `onProgress` notifications interleave by completion order (each carries its own file). Changes live in the host bundle and require the user to restart the DSH service to take effect. Related benchmark infrastructure is recorded in [SSH plugin benchmark baseline](../testing/2026-12-18-ssh-plugin-benchmark-baseline.md).
