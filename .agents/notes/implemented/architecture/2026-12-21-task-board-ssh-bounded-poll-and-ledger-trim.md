# Agent Note: Task board SSH bounded poll concurrency and linear ledger trim loop

Status: implemented

## Problem

Each polling tick in `SshRunEngine` processed active runs serially, and for runs without byte changes on the remote log still issued separate remote `status` reads plus `statusAndTail`-less probes over SSH, costing 1-2 sequential RTTs per run per 2-second interval. Under simulated 10 ms exec RTT with 16 active runs, `status`+`tail` pairs made 32 sequential `exec` calls. Ledger writes also recomputed serialized payload bytes repeatedly: `writePayload` could rewrite equivalent payloads in places that did not pre-check byte equality, and `trimSshLedgerPayload` dropped oldest history entries via `history.slice(1)` followed by serializing the entire candidate payload with `JSON.stringify` + `TextEncoder` on every iteration, making trimming O(N^2) in serialized bytes for large history arrays.

## Decision

`SshRemote` adds `statusAndTail(ref, offset, limit)` backed by `buildStatusAndTailCommand` / `parseStatusAndTailOutput` in `src/core/launcher.ts`, executing `status` and `tail` in one `ssh.exec` with a fixed `\n__dsh_tb_ssh_status_tail__\n` separator (all interpolated paths quoted via `src/core/shell.ts`; tail byte budget and `limit` unchanged). If the output lacks the separator — e.g. a scripted fake transport that only executes the first verb — `SshRemote.statusAndTail` falls back internally to separate `status` and `tail` calls. `SshRunEngine` uses `statusAndTail` when `typeof remote.statusAndTail === 'function'` and otherwise calls `remote.status` and `remote.tail` separately, so duck-typed test remotes without `statusAndTail` keep working unchanged.

`poll()` runs jobs through a bounded index-cursor pool with concurrency `min(options.pollConcurrency ?? 4, jobs.length)`, keeping the `polling` re-entrancy guard, per-run error capture and a single `finally` summary publish; per-run status/cancel/settle/follow-up logic is unchanged. Remote reads overlap across runs while synchronous `integration.write` calls run to completion on Node's event loop (verified in `dsh-task-board`: `writeIntegration -> saveTaskRecord -> commit` contains no `await` and commits atomically via `writeFileSync`+`fsyncSync`+`renameSync`), and each run owns a distinct `taskId`.

`writePayload` compares canonicalized JSON of the candidate payload against a fresh `integration.read(taskId)` (both normalized through `readHostPayload` and serialized via `writeHostPayload(..., 0)` which aligns `version` and omits automatic `updatedAt`) and skips `integration.write` when byte-identical, while always writing on any real field difference, first write or external board edit. `trimSshLedgerPayload` advances a cursor instead of `history.slice(1)` and decrements a cached byte count by the exact `JSON` byte length of each dropped element plus its separating comma, measuring non-dropped sizes only once, keeping trim order, output objects and `JSON.stringify` bytes identical to the previous implementation.

## Testing

`tests/poll-tick-pbt.spec.ts` covers: steady ticks producing zero writes with byte-identical stored JSON and exact writes for changed runs; merged path reducing remote `exec` from 2 to 1 per active run per changing tick (`12 -> 6` for 6 runs) matching split fallback board payloads and log windows with `deepStrictEqual`, plus duck-typed fallback; 100 PRNG offset/limit cases (`toStrictEqual`) with multi-byte characters, tag collisions and missing-delimiter transport fallback; N=30 active runs peaking at exactly 4 concurrent remote reads; 80 PRNG arrival orders comparing concurrency 1 vs 4; `forAll` (`runs = 400`) comparing `trimSshLedgerPayload` against an independent reference with `toStrictEqual` and `JSON.stringify` equality; and identical-vs-mutated/external-changed payload write decisions. Full `dsh-task-board-ssh` vitest suite passes (37 files, 337 tests).

`benchmarks/ssh/perf-taskboard-poll.mjs` measures real `SshRunEngine` instances (16 active runs, 10 ms simulated exec RTT, ~500 KB in-memory ledger serialized per write) alongside a clearly labeled legacy reference that always runs `status`+`tail` and writes every tick, verifying `JSON.stringify` byte equality and `deepStrictEqual` outside timing. Measured results are tabulated in [benchmarks/ssh/README.md](../../../../../../benchmarks/ssh/README.md).

## Alternatives considered

Adding an async Promise chain around `integration.write` was rejected: synchronous ledger commits already serialize run-to-completion on the event loop, and wrapping them in promises would break the synchronous boolean contract of `writePayload` and delay persistence.

Batching multiple runs into one cross-run `HostTaskLedger` transaction per tick was deferred: `HostTaskLedger` lives in `packages/dsh-task-board` outside this package's extension service face, and `integration.write` is per-task. Skipping unchanged writes plus in-flight concurrency captures most of the steady-state cost without modifying another package.

Raising default poll concurrency above 4 was deferred: 4 balances SSH channel fan-out against single-host sshd connection limits.

## Consequences

Against the real `SshRunEngine` with serial split `status`/`tail` (`pollConcurrency: 1`) at 10 ms simulated RTT, changing ticks drop from 32 to 16 `exec` calls and median tick wall time falls from 340.90 ms to 46.12 ms (7.39x), while steady ticks fall from 164.10 ms to 42.56 ms (3.86x, already 0 writes in baseline). Payload trim on 50-entry history drops from 1.837 ms to 0.781 ms median (2.35x) with byte-identical output. Cross-run `HostTaskLedger` single-transaction batching remains a possible future `dsh-task-board` API improvement. Changes run in the host half and require restarting the DSH service to take effect. Companion runner and trim work is recorded in [Task board SSH runner process identity and linear ledger text bound](2026-12-21-task-board-ssh-runner-identity-and-ledger-trim.md).
