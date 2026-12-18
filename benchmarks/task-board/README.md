# Task-board plugin benchmarks

Reproducible local benchmark suite for the task-board related plugins in this repository:
`packages/dsh-task-board`, `packages/dsh-task-board-ssh`, `packages/dsh-task-board-github`,
`packages/dsh-task-board-team` and `packages/dsh-task-board-remote`.

## Run

```sh
node benchmarks/task-board/run.mjs                 # full suite, human-readable table
node benchmarks/task-board/run.mjs --json          # machine-readable JSON
node benchmarks/task-board/run.mjs --list          # list scenarios
node benchmarks/task-board/run.mjs --filter=team --iterations=3 --warmup=2
node benchmarks/task-board/run.mjs --out=benchmarks/task-board/baseline.json
```

`pnpm bench:task-board` is the shorthand for the default run.

## Method

- Every scenario uses synthetic deterministic fixtures; ledger scenarios write to OS temp directories that are removed on exit. No real workspace, credential, hub, GitHub token or `~/.dsh` data is touched.
- The runner warms up each scenario twice by default, then records the wall-clock time of each iteration with `performance.now()` and reports median, minimum, mean and units per second.
- The comparison contract is the median of the same scenario on the same machine before and after a change. Absolute times vary with CPU, Node version and load; ratios are the signal.
- Provider scenarios compose the production board and provider code with contract-conforming in-process fakes: `TeamSyncService.sweep` runs the real `HostTaskBoardService` + `HostTaskLedger` + `HubClient` over the `FakeHub` transport, and `GitHubSyncService.syncRepository` runs over the `FakeBoard` + `FakeGitHubBackend` doubles used by the package tests. The team sweep scenario makes every POST `/claim` return `409 LEASE_HELD_BY_OTHER` to measure per-issue claim resolution during a full sweep.
- `dsh-task-board-ssh` already has parser/ledger/launcher scenarios in `benchmarks/ssh`; this suite adds the queue admission path.

## Scenarios

| Scenario | What it measures |
| --- | --- |
| `store.parseRows.1000x20` | `parseLedgerRows` normalizes 1,000 tasks x 20 executions |
| `ledger.load.1000x20` | `HostTaskLedger` constructor loads and normalizes a seeded 1,000-task x 20-execution ledger |
| `ledger.apply.update.1000` | `HostTaskLedger.applyRequest` update with an atomic commit on a 1,000-task ledger |
| `ledger.runtimeView.1000x20` | `HostTaskLedger.runtimeView` over 1,000 tasks x 20 executions (100 calls per run) |
| `wire.projection.1000` | `projectSnapshotForWire` credential stripping over 1,000 integration payloads |
| `schedule.nextRun.200` | `nextRunAtMs` evaluates 200 cron rules in UTC |
| `client.recency.20k` | `groupByRecency` sorts and buckets 20,000 cards in `Asia/Shanghai` |
| `client.source-group.5k` | `groupTasksBySource` buckets 5,000 provider-linked tasks |
| `github.materialize.1000` | `materializeTaskFromIssue` projects 1,000 issues with ~2 KB bodies |
| `github.reconcile.1000` | `reconcileIssueWithTask` reconciles 1,000 unchanged issues with ~2 KB bodies |
| `github.sync.300.unchanged` | `GitHubSyncService.syncRepository` passes 300 unchanged ~2 KB issues |
| `github.sync.300.changed` | `GitHubSyncService.syncRepository` updates 300 issues whose `updated_at` moved |
| `team.sweep.claim-race.1000` | `TeamSyncService.sweep` lists 1,000 claimable issues over 1,000 linked cards; every claim loses a race |
| `remote.snapshot.1000` | `createBoardMethods` `board.snapshot` serializes a full 1,000-task board for a legacy bridge |
| `ssh.queue.admit.1000` | `admitRuns` orders and slices 1,000 queued SSH runs (100 calls per run) |

## Baseline

The recorded baseline lives in [baseline.json](baseline.json). It was captured on Node v26.13.1, linux-x64, Intel Core i5-13500HX, base commit `4f98a8c958a3` (2026-12-18):

| Scenario | Baseline median |
| --- | ---: |
| `store.parseRows.1000x20` | 4.03 ms |
| `ledger.load.1000x20` | 28.80 ms |
| `ledger.apply.update.1000` | 13.79 ms |
| `ledger.runtimeView.1000x20` | 2.83 ms |
| `wire.projection.1000` | 1.07 ms |
| `schedule.nextRun.200` | 3.09 ms |
| `client.recency.20k` | 30.99 ms |
| `client.source-group.5k` | 0.84 ms |
| `github.materialize.1000` | 3.47 ms |
| `github.reconcile.1000` | 4.43 ms |
| `github.sync.300.unchanged` | 10.21 ms |
| `github.sync.300.changed` | 13.10 ms |
| `team.sweep.claim-race.1000` | 1063.58 ms |
| `remote.snapshot.1000` | 4.97 ms |
| `ssh.queue.admit.1000` | 1.33 ms |

## After optimizations (2026-12-18)

Post-change measurements live in [after.json](after.json). Same-machine ratios against the baseline above:

| Scenario | Baseline | After | Ratio |
| --- | ---: | ---: | ---: |
| `store.parseRows.1000x20` | 4.03 ms | 2.43 ms | 1.66x |
| `ledger.load.1000x20` | 28.80 ms | 29.36 ms | 0.98x (noise) |
| `ledger.apply.update.1000` | 13.79 ms | 14.01 ms | 0.98x (noise) |
| `ledger.runtimeView.1000x20` | 2.83 ms | 3.12 ms | 0.91x (noise) |
| `wire.projection.1000` | 1.07 ms | 1.10 ms | 0.97x (noise) |
| `schedule.nextRun.200` | 3.09 ms | 3.20 ms | 0.97x (noise) |
| `client.recency.20k` | 30.99 ms | 30.79 ms | 1.01x |
| `client.source-group.5k` | 0.84 ms | 0.73 ms | 1.15x |
| `github.materialize.1000` | 3.47 ms | 3.43 ms | 1.01x |
| `github.reconcile.1000` | 4.43 ms | 4.47 ms | 0.99x |
| `github.sync.300.unchanged` | 10.21 ms | 9.76 ms | 1.05x |
| `github.sync.300.changed` | 13.10 ms | 13.26 ms | 0.99x |
| `team.sweep.claim-race.1000` | 1063.58 ms | 9.22 ms | 115.36x |
| `remote.snapshot.1000` | 4.97 ms | 4.52 ms | 1.10x |
| `ssh.queue.admit.1000` | 1.33 ms | 1.04 ms | 1.29x |
 | `store.parseRows.1000x20` | 4.03 ms | 2.44 ms | 1.65x |
 | `ledger.load.1000x20` | 28.80 ms | 29.17 ms | 0.99x (noise) |
 | `ledger.apply.update.1000` | 13.79 ms | 14.17 ms | 0.97x (noise) |
 | `ledger.runtimeView.1000x20` | 2.83 ms | 2.58 ms | 1.10x |
 | `wire.projection.1000` | 1.07 ms | 1.12 ms | 0.95x (noise) |
 | `schedule.nextRun.200` | 3.09 ms | 3.27 ms | 0.94x (noise) |
 | `client.recency.20k` | 30.99 ms | 31.95 ms | 0.97x (noise) |
 | `client.source-group.5k` | 0.84 ms | 0.34 ms | 2.44x |
 | `github.materialize.1000` | 3.47 ms | 3.56 ms | 0.97x |
 | `github.reconcile.1000` | 4.43 ms | 4.61 ms | 0.96x |
 | `github.sync.300.unchanged` | 10.21 ms | 10.33 ms | 0.99x |
 | `github.sync.300.changed` | 13.10 ms | 13.37 ms | 0.98x |
 | `team.sweep.claim-race.1000` | 1063.58 ms | 9.60 ms | 110.78x |
 | `remote.snapshot.1000` | 4.97 ms | 4.55 ms | 1.09x |
 | `ssh.queue.admit.1000` | 1.33 ms | 1.06 ms | 1.25x |

Resident-index result: `TeamSyncService.sweep` used to rebuild and re-validate the whole linked-card list for every claimable issue (`O(I * T)` with payload validation per call). The sweep now builds one issueId -> taskId index from a single linked read per pass, and the extension registry no longer re-serializes ledger-validated payloads on `linked()`. On the 1,000-card claim-race fixture the full sweep drops from 1063.58 ms to 9.60 ms (110.78x). This is the real end-to-end path that meets the 100x target; all other scenarios report their measured ratios.

## Related goals

- Performance target: at least one real end-to-end path reaches 100x versus this baseline; every other scenario reports its measured ratio.
- Size target: reduce git-tracked lines across the five task-board packages toward half the baseline without breaking behavior.
- Regression discipline: every fixed bug leaves a property or model-checking test, and implicit invariants are either proven exhaustively or a counterexample is recorded.
