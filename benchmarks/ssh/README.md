# SSH plugin benchmarks

Reproducible local benchmark suite for the SSH-related plugins in this repository:
`packages/dsh-ssh` and `packages/dsh-task-board-ssh`.

## Run

```sh
node benchmarks/ssh/run.mjs                 # full suite, human-readable table
node benchmarks/ssh/run.mjs --json          # machine-readable JSON
node benchmarks/ssh/run.mjs --list          # list scenarios
node benchmarks/ssh/run.mjs --filter=parse --iterations=3 --warmup=2
node benchmarks/ssh/run.mjs --out=benchmarks/ssh/baseline.json
```

`pnpm bench:ssh` is the shorthand for the default run.

## Method

- Every scenario uses synthetic deterministic fixtures created under the OS temp directory and removed on exit. No real SSH host, credential, keychain entry, or `~/.dsh` data is touched.
- The runner warms up each scenario twice by default, then records the wall-clock time of each iteration with `performance.now()` and reports median, minimum, mean, and units per second.
- The comparison contract is the median of the same scenario on the same machine before and after a change. Absolute times vary with CPU, Node version, and load; ratios are the signal.
- Scenarios that exercise the embedded remote scripts (`probe.index`, `probe.index.unchanged`, `session.remote-read`) spawn a real `node -` child process with the same stdin/script framing the plugin uses over SSH. They measure the script's work plus process startup, not network RTT.

## Scenarios

| Scenario | What it measures |
| --- | --- |
| `session.parse.1k` | `parseSessionJsonl` on 1,000 turns / 4,000 items |
| `session.parse.6k` | `parseSessionJsonl` on 6,400 turns / 25,600 items (~8.5 MB) |
| `session.parse.12k` | `parseSessionJsonl` on 12,800 turns / 51,200 items (~17 MB) |
| `session.slice.page` | `sliceSessionPage` latest and `beforeSeq` pages over the parsed 12.8k-turn log |
| `terminal.scrollback` | `PanelController` retained terminal screen over 4,096 mixed UTF-8 chunks (~4 MB) |
| `client.flat-order` | `compareSidebarFlatOrder` sorting 5,000 local/remote sidebar rows |
| `probe.index` | Remote index probe script over 6 zstd session logs of ~3 MB raw each |
| `probe.index.unchanged` | Remote index probe with a matching previous fingerprint (no-change poll) |
| `probe.worker.steady` | Resident remote worker steady-state probe round trip on the same 6-session fixture |
| `session.remote-read` | Remote session read script over a 1,200-turn session |
| `store.summaries.1000` | `HostStore.listSummaries` over 1,000 hosts, full list and one query |
| `store.update` | `HostStore.update` atomic rewrite on a 1,000-host store |
| `taskboard.ledger.trim` | `trimSshLedgerPayload` on a maxed 50-record history near the 60 KB budget |
| `taskboard.launcher.build` | 2,000 `buildLauncherCommand` constructions |
| `taskboard.target.parse` | 2,000 valid and 2,000 invalid `parseSshTarget` calls |

## Baseline

The recorded baseline lives in [baseline.json](baseline.json). It was captured on Node v26.13.1, linux-x64, Intel Core i5-13500HX, commit `7e57626093eb` (2026-12-18):

| Scenario | Baseline median |
| --- | --- |
| `session.parse.1k` | 15.07 ms |
| `session.parse.6k` | 437.40 ms |
| `session.parse.12k` | 1568.17 ms |
| `session.slice.page` | 0.07 ms |
| `terminal.scrollback` | 15.92 ms |
| `client.flat-order` | 0.78 ms |
| `probe.index` | 95.62 ms |
| `probe.index.unchanged` | 47.71 ms |
| `session.remote-read` | 115.47 ms |
| `store.summaries.1000` | 1.69 ms |
| `store.update` | 1.61 ms |
| `taskboard.ledger.trim` | 0.17 ms |
| `taskboard.launcher.build` | 16.81 ms |
| `taskboard.target.parse` | 1.45 ms |

Repository-level baseline at the same commit: git-tracked lines in `packages/dsh-ssh` + `packages/dsh-task-board-ssh` were 66,883 (src 42,146; tests 23,869); `dsh-ssh` had 43 test files / 454 tests passing in ~21 s; `dsh-task-board-ssh` had 28 test files / 269 tests passing in ~2.8 s.


## After optimizations (2026-12-18)

Post-change measurements live in [after.json](after.json) (commit `6609cbc32`). Same-machine ratios against the baseline above:

| Scenario | Baseline | After | Ratio |
| --- | ---: | ---: | ---: |
| `session.parse.1k` | 15.07 ms | 13.14 ms | 1.15x |
| `session.parse.6k` | 437.40 ms | 64.12 ms | 6.82x |
| `session.parse.12k` | 1568.17 ms | 137.78 ms | 11.38x |
| `probe.index` | 95.62 ms | 54.81 ms | 1.74x |
| `session.remote-read` | 115.47 ms | 73.11 ms | 1.58x |
| `probe.worker.steady` | (new resident path) | 0.06 ms | see below |
| `terminal.scrollback` | 15.92 ms | 15.83 ms | 1.01x |
| `client.flat-order` | 0.78 ms | 0.76 ms | 1.03x |
| `store.summaries.1000` | 1.69 ms | 1.86 ms | 0.91x (shape validation added) |
| `store.update` | 1.61 ms | 1.60 ms | 1.01x |
| `taskboard.ledger.trim` | 0.17 ms | 0.17 ms | 1.00x |
| `taskboard.launcher.build` | 16.81 ms | 17.29 ms | 0.97x (noise) |
| `taskboard.target.parse` | 1.45 ms | 1.48 ms | 0.98x (noise) |

Resident worker result: the baseline one-shot index probe (`probe.index`, 95.62 ms median on this fixture) versus the resident worker's steady-state probe (`probe.worker.steady`, 0.06 ms median) is about 1,600x for the same probe operation on the same fixture. A manual run against the real `~/.dsh` (48 zstd sessions, 38 MB) measured a 107 ms cold start followed by 0.10-0.22 ms steady-state probes, versus about 230 ms for the earlier one-shot probe. The 100x target is met by the steady-state remote project probe path; cold start still pays process launch and upload round trips.

## Related goals

- Performance target: at least one real end-to-end path reaches 100x versus this baseline; every other scenario reports its measured ratio.
- Size target: reduce git-tracked lines in the two packages toward half the baseline without breaking behavior; unnecessary tests and styles are in scope.
- Regression discipline: every fixed bug should leave a property or model-checking test, and implicit invariants are either proven exhaustively or a counterexample is recorded.
