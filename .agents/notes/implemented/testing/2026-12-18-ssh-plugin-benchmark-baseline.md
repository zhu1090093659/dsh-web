# Agent Note: SSH plugin benchmark baseline

Status: implemented

## Problem

The SSH-related plugins (`packages/dsh-ssh`, `packages/dsh-task-board-ssh`, and later the `packages/dsh-agents` SSH harness runner) had no reproducible performance baseline, so 100x speed and 50% size-reduction goals could not be measured or compared across changes. Two hot paths were visibly expensive: the remote index probe decompressed every zstd-compressed session log in full just to read the first header line, and `parseSessionJsonl` rescanned the whole item list on every `turn/end`.

## Decision

Add `benchmarks/ssh/run.mjs`, a standalone deterministic benchmark runner that transpiles the TypeScript sources with the workspace compiler and exercises 23 scenarios covering session parsing and slicing, terminal scrollback, sidebar ordering, the embedded remote index and session-read scripts, the resident worker steady state, cold start and large-frame line framing (`worker.frame.large`), the persisted-snapshot cold-start fast path, host store reads/writes, task-board ledger, launcher, and target paths, and the dsh-agents SSH harness runner's shell quoting, text bounding, probe and start/status paths. Synthetic fixtures live under the OS temp directory and are removed on exit; no real SSH host, credential, keychain entry, or `~/.dsh` data is touched. `pnpm bench:ssh` is the shorthand command. The recorded baseline is `benchmarks/ssh/baseline.json`, summarized in `benchmarks/ssh/README.md`.

Measurement contract: the 100x target compares the median of the same scenario on the same machine before and after a change, and requires at least one real end-to-end path to reach 100x while every other scenario reports its measured ratio. The resident worker steady state carries that 100x result; a literal 100x cold start is below the measured process-launch floor (0.96 ms budget versus 46.36 ms for an empty `node` spawn and 1.16 ms for an empty `/bin/sh`), so the cold-start goal is the achievable persisted-snapshot fast path and the floor proof recorded in `benchmarks/ssh/README.md`. The size target counts git-tracked lines across both packages (baseline 66,883; src 42,146; tests 23,869), may include unnecessary test and style files, and requires all test, type, lint, documentation, i18n, and emoji gates to stay green without removing behavior.

## Baseline

On Node v26.13.1, linux-x64, Intel Core i5-13500HX, commit `7e57626093eb`: `session.parse.1k` 15.07 ms, `session.parse.6k` 437.40 ms, `session.parse.12k` 1568.17 ms, `session.slice.page` 0.07 ms, `terminal.scrollback` 15.92 ms, `client.flat-order` 0.78 ms, `probe.index` 95.62 ms, `probe.index.unchanged` 47.71 ms, `session.remote-read` 115.47 ms, `store.summaries.1000` 1.69 ms, `store.update` 1.61 ms, `taskboard.ledger.trim` 0.17 ms, `taskboard.launcher.build` 16.81 ms, `taskboard.target.parse` 1.45 ms. `dsh-ssh` had 43 test files / 454 passing tests in about 21 s; `dsh-task-board-ssh` had 28 test files / 269 passing tests in about 2.8 s.

## Alternatives considered

Running the measurements through Vitest Bench would tie timings to the test runner's transform, isolation, and reporter overhead, and child-process scenarios do not fit its model cleanly. A standalone runner keeps the comparison surface small and the output reproducible.

Benchmarking only pure helper functions would miss the embedded remote scripts, which are where the probe and session-read cost actually lives. The suite therefore executes those scripts as real `node -` child processes with the same framed stdin/stdout protocol used over SSH.

Benchmarking the live `~/.dsh` store would include private session data and drift with normal use. Synthetic fixtures give deterministic inputs and a stable ratio, at the cost of absolute times that differ from a real remote.

## Consequences

The suite is an explicit developer command, not a CI timing gate, because wall-clock medians are noisy under shared CI runners. Absolute numbers depend on CPU, Node version, and machine load; only same-machine before/after ratios are the contract. Performance or size claims for these packages should cite this suite and rerun it after parser, probe-script, client-render, or store changes. The cold-start snapshot fast path also has a `probe.cache.cold`/`probe.cache.stale` pair and a `probe.worker.cold` scenario; the resident worker and cold-start numbers live in `after.json` and the README tables.
