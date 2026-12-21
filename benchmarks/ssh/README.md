# SSH plugin benchmarks

Reproducible local benchmark suite for the SSH-related plugins in this repository:
`packages/dsh-ssh`, `packages/dsh-task-board-ssh`, and the `packages/dsh-agents` SSH harness runner.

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
| `agents.shell.quote-join` | `harnessShellQuote` / `harnessShellJoin` over 50,000 mixed metacharacter word lists |
| `agents.text.bound` | `boundHarnessText` across six byte caps plus `firstNonEmptyLine` over multi-byte text (20,000 rounds) |
| `agents.ssh.probe` | `SshHarnessRunner.probe` over a fake ssh face: version, long stderr failure and timeout (12,000 probes) |
| `agents.ssh.start-status` | `SshHarnessRunner.start` over a fake ssh face: command build, upload, status poll and multi-chunk base64 log fetch (20 runs) |
| `worker.frame.large` | `RemoteProbeWorker` line framing and envelope decode of one 8 MiB raw JSON frame in 32 KiB chunks |

| `probe.cache.cold` | cold-start probe fast path (shell stamp check + persisted remote snapshot): same 6-session fixture |
| `probe.cache.stale` | cold-start shell stamp check when a session file is newer than the snapshot (falls back to full probe) |
| `probe.worker.cold` | persistent remote worker cold start: spawn child, wait ready, first probe on the 6-session fixture |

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

## Cold-start probe cache (2026-12-19)

New scenarios exercise the cold path (no live worker) covered by the persisted remote snapshot and its POSIX shell stamp check (`buildIndexCacheCheckCommand` / `decodeIndexCacheCheck`):

| Scenario | What it measures |
| --- | --- |
| `probe.cache.cold` | cold-start fast path: one `/bin/sh` stamp check (`find -newer` plus a shell `read` of the snapshot) and host decode on the same 6-session fixture |
| `probe.cache.stale` | the same stamp check when one session file is newer than the snapshot (falls back to a full probe) |
| `probe.worker.cold` | resident worker cold start: spawn the worker child, wait for ready, run the first probe |

Same-machine measurements are recorded in `after.json`; the ratio column compares the same-machine median against the recorded baseline above:

| Scenario | Baseline | After | Ratio |
| --- | ---: | ---: | ---: |
| `probe.worker.steady` | 95.62 ms (one-shot probe) | 0.03 ms | ~3187x |
| `probe.cache.cold` | 95.62 ms | 8.01 ms | ~11.9x |
| `probe.worker.cold` | 95.62 ms | 59.06 ms | ~1.6x |
| `probe.index` (full node probe, no snapshot) | 95.62 ms | 60.66 ms | ~1.6x |
| `probe.cache.stale` | 95.62 ms (check only before fallback) | 7.09 ms | check-only |

### Physical floor for a 100x cold start

The baseline median is 95.62 ms, so a 100x cold start must finish in at most 0.96 ms. Measured floors on the reference machine (Node v26.13.1, linux-x64, i5-13500HX):

- spawning an empty `node -e ''`: 46.36 ms median (min 42.61 ms);
- spawning an empty `/bin/sh -c :`: 1.16 ms median (min 0.83 ms);
- a single `stat` invocation: 3.84 ms median.

Any cold path that starts a fresh process on the remote host pays at least the empty-shell floor (1.16 ms) before touching a file, and a Node probe pays about 46 ms. The 0.96 ms budget is therefore below the process-launch floor (1.2x below the empty shell and 48x below Node) before any SSH round trip or file I/O. A literal 100x cold start is not reachable while a remote process must be spawned; the achievable cold-start improvement is the persisted snapshot fast path above (about 10-18x depending on machine load), while the resident worker steady state carries the 100x target. Wall-clock medians move with machine load; the ratio contract compares same-machine medians. The 2026-12-19 `after.json` run recorded `agents.shell.quote-join` 27.65 ms, `agents.text.bound` 55.74 ms, `agents.ssh.probe` 11.27 ms and `agents.ssh.start-status` 104.28 ms as the first baseline for the dsh-agents SSH runner scenarios.
## Related goals

- Performance target: at least one real end-to-end path reaches 100x versus this baseline; every other scenario reports its measured ratio; the cold-start path targets the achievable maximum (persisted snapshot fast path) with the process-launch floor documented above.
- Size target: reduce git-tracked lines in the two packages toward half the baseline without breaking behavior; unnecessary tests and styles are in scope.
- Regression discipline: every fixed bug should leave a property or model-checking test, and implicit invariants are either proven exhaustively or a counterexample is recorded.

## Worker line framing benchmark (2026-12-21)

`worker.frame.large` feeds one 8 MiB raw JSON frame in 32 KiB chunks through `RemoteProbeWorker` framing, `decodeWorkerEnvelope` and `JSON.parse` with no child process or network. Same-machine interleaved A/B on this machine (11 pairs after 3 warmup pairs, old `worker.ts` from `bd8d95738` against linear chunk-local framing):

| Scenario | Before median | After median | Ratio |
| --- | ---: | ---: | ---: |
| `worker.frame.large` (interleaved pair A/B) | 395.93 ms | 9.44 ms | 41.9x |

Standalone `node benchmarks/ssh/run.mjs --filter=worker.frame.large` measured a median of 5.86 ms (min 4.33 ms). The remaining median time is dominated by full `JSON.parse` of the 8 MiB string; framing-only micro-benchmarks without JSON parsing measured 122.1x at 8 MiB and 149.9x at 16 MiB. The linear framer also removes multi-second synchronous host event-loop stalls on large responses.

## Standalone optimization benchmarks (2026-12-21)

Standalone scripts run directly from the repository root without `run.mjs`; each script verifies semantic equivalence (`deepStrictEqual`) between baseline and optimized paths before or during timing and prints median timings with simulated per-exec RTT.

| Script | Scenario | Before median | After median | Ratio | Structural change |
| --- | --- | ---: | ---: | ---: | --- |
| `node benchmarks/ssh/perf-agents-log.mjs` (20 ms simulated RTT per exec) | Small one-shot finish log (200 KiB stdout + 20 KiB stderr) | 128.45 ms | 35.97 ms | 3.57x | 5 -> 1 `exec` calls |
| `node benchmarks/ssh/perf-agents-log.mjs` (20 ms simulated RTT per exec) | Large log (4 MiB stdout + 20 KiB stderr) | 295.65 ms | 289.38 ms | 1.02x | 9 -> 8 `exec` calls (oversized stdout falls back to chunked reads) |
| `node benchmarks/ssh/perf-worker-cache.mjs` (10 ms simulated RTT, simulated node boot 30 ms, median of 12 interleaved cycles) | Steady-state worker reconnect after install (119,030-byte script) | 140.15 ms | 43.98 ms | 3.19x | 3 steps / 3 RTTs / 119,030 B upload -> 1 channel open / 1 RTT / 0 B |
| `node benchmarks/ssh/perf-worker-cache.mjs` (40 ms simulated RTT, median of 12 interleaved cycles) | Steady-state worker reconnect after install | 229.57 ms | 73.82 ms | 3.11x | 3 steps / 3 RTTs / 119,030 B upload -> 1 channel open / 1 RTT / 0 B |

| `node benchmarks/ssh/perf-sftp.mjs` (virtual RTT 5 ms, chunkSize 32 KiB) | 16 MiB put (chunk concurrency 8 -> 64) | 350.00 ms | 70.00 ms | 5.00x | per-transfer window 8 -> 64 chunks |
| `node benchmarks/ssh/perf-sftp.mjs` (virtual RTT 5 ms) | 16 MiB get (8 + fstat -> 64 + `fileSize`) | 340.00 ms | 55.00 ms | 6.18x | window 8 -> 64 and `fstat` RTT 1 -> 0 |
| `node benchmarks/ssh/perf-sftp.mjs` (virtual RTT 5 ms) | 32 small-file directory upload (serial -> 4-way) | 560.00 ms | 190.00 ms | 2.95x | max concurrent `fastPut` 1 -> 4 (cap 4), shared mkdir promises |
| `node benchmarks/ssh/perf-sftp.mjs` (virtual RTT 20 ms) | 16 MiB put (chunk concurrency 8 -> 64) | 1400.00 ms | 280.00 ms | 5.00x | per-transfer window 8 -> 64 chunks |
| `node benchmarks/ssh/perf-sftp.mjs` (virtual RTT 20 ms) | 16 MiB get (8 + fstat -> 64 + `fileSize`) | 1360.00 ms | 220.00 ms | 6.18x | window 8 -> 64 and `fstat` RTT 1 -> 0 |
| `node benchmarks/ssh/perf-sftp.mjs` (virtual RTT 20 ms) | 32 small-file directory upload (serial -> 4-way) | 2240.00 ms | 760.00 ms | 2.95x | max concurrent `fastPut` 1 -> 4 (cap 4) |

The one-time cache installation during cold start costs more than a plain reconnect (~150.95 ms at 10 ms RTT, ~270.53 ms at 40 ms RTT in the same model); subsequent idle-timeout reconnects within the same host process amortize it. Remote script byte size depends on the embedded parser payload and is read from the live `buildRemoteWorkerScript()` at benchmark runtime.| `node benchmarks/ssh/perf-tail-projection.mjs` (16.52 MB / 48,000 items / 1,000 turns base, median of 20 rounds) | Tail append of 1 turn (+98 lines): full re-parse vs incremental projector | 163.58 ms | 2.99 ms | 54.78x | incremental feed + dirty-COW snapshot; p90 3.84 ms, 20/20 `deepStrictEqual` |
| `node benchmarks/ssh/perf-tail-projection.mjs --turns=10` (same base, median of 20 rounds) | Tail append of 10 turns (+980 lines) | 183.01 ms | 4.35 ms | 42.04x | incremental feed + dirty-COW snapshot; p90 5.89 ms, 20/20 `deepStrictEqual` |

`perf-tail-projection.mjs` times pure `parse` + snapshot build only and runs `assert.deepStrictEqual` against a full re-parse outside timing on every measured round. `perf-sftp.mjs` drives the real `sftp.ts` Promise pools against a deterministic discrete-event virtual RTT clock (32 KiB windows, simulated open/fstat/close RTTs), so its ms figures are simulated RTT times rather than physical wall time; windowed throughput approaches the 8x chunk-concurrency ratio bounded by the fixed round-trip terms.

## CSS CDP viewport geometry property scenes

High-value pure CSS and viewport-layout roots are also checked against real Chromium layout via CDP (separate from default vitest so environments without Chrome never break `pnpm test`):

```sh
pnpm bench:ssh:css-geometry
node benchmarks/ssh/css-geometry-properties.mjs --runs=64 --screenshot=/tmp/css-geometry-evidence.png
```

The script compiles `remote-projects.module.css` with lightningcss (`[hash]_[local]` and the resulting `classMap`), extracts the real `computeSidebarMenuFrame` from `DeviceSelector.tsx` via the TypeScript AST, and drives its own isolated headless Chrome (`--remote-debugging-port=0`, temporary `user-data-dir` under `os.tmpdir()`, `file://` fixture, process-group cleanup in `finally`). No running DSH service, real profile, or `~/.dsh` data is touched.

| Scene | Geometry invariant checked | Latest clean local run (48 runs per scene, 384 total) |
| --- | --- | --- |
| 1. `diff_*` dynamic keys | `cls["diff_" + kind]` resolves 5 distinct classes; add/del/hunk/meta/ctx computed colors do not collide | PASS (add rgb(22,163,74), del rgb(239,68,68), hunk rgb(59,130,246), meta rgb(136,136,136)) |
| 2. Sidebar menu frame bounds | `computeSidebarMenuFrame` + `--ssh-sidebar-menu-*` CSS variables stay inside viewport and max-height | PASS (min right margin 30px; width/left delta 0px) |
| 3. 28px session row single line | Row height 28px, title single line <=21px, row never wider than container | PASS (height [28,28], max title height 20px, overflow 0px) |
| 4. Meta width caps | Remote `.sessionMetaLine` <=40% and local `.sessionMetaLocal` <=38%, static in-flow | PASS (max ratios 0.3734 and 0.3584) |
| 5. Hover vs touch actions | Desktop non-hover actions none, `:hover` actions shown with resting hidden, touch actions shown and time hidden | PASS (48 runs across both modes) |
| 6. Primary button tokens | Fill never equals `--dsw-alias-brand-primary` sentinel and contrast >= 4.5 | PASS (min contrast ratio 6.22) |
| 7. Menu scroll and hit test | `.menuPortal` height capped at 440px / `100vh - 24px`; last item fully visible and `elementFromPoint` hit | PASS (max height 440px, all hit tests matched) |
| 8. Narrow sidebar overflow | Narrow containers (140-240px) with forced hover action strip do not overflow horizontally | PASS (max row excess 0px) |

Measured page-side elapsed time for all 384 runs: 535-653 ms. For scenes 5 and 8, headless Chrome reports `matchMedia("(hover: hover)")` as false and CDP `setEmulatedMedia` does not override `hover`, so the test stylesheet maps `@media (hover: hover)` to `@media all` and `@media (hover: none)` to `@media not all` (or inverse) with rule bodies unchanged, and uses real CDP `CSS.forcePseudoState` for `:hover`. Design rationale and cross-links are in `.agents/notes/implemented/testing/2026-12-21-ssh-css-cdp-geometry-property-scenes.md`.


## Current full-suite run (2026-12-21, commit f957ccf11)

Measured on this checkout with `node benchmarks/ssh/run.mjs --json` on a quiet machine (Node v26.13.1, linux-x64, 13th Gen Intel(R) Core(TM) i5-13500HX). Medians below are this run; ratio is `recorded baseline median / this-run median` against the 2026-12-18 `7e57626093eb` baseline table above, so values >1x mean faster and values <1x mean slower than that old baseline. New scenarios added after that baseline show `n/a (new scenario)`.

| Scenario | Baseline median (2026-12-18) | This-run median (2026-12-21) | Ratio vs baseline |
| --- | ---: | ---: | ---: |
| `session.parse.1k` | 15.07 ms | 15.31 ms | 0.98x |
| `session.parse.6k` | 437.40 ms | 94.85 ms | 4.61x |
| `session.parse.12k` | 1568.17 ms | 214.57 ms | 7.31x |
| `session.slice.page` | 0.07 ms | 0.08 ms | 0.87x |
| `terminal.scrollback` | 15.92 ms | 18.45 ms | 0.86x |
| `client.flat-order` | 0.78 ms | 0.81 ms | 0.96x |
| `probe.index` | 95.62 ms | 64.55 ms | 1.48x |
| `probe.index.unchanged` | 47.71 ms | 54.24 ms | 0.88x |
| `probe.worker.steady` | n/a (new) | 0.10 ms | n/a (new scenario) |
| `probe.cache.cold` | n/a (new) | 6.22 ms | n/a (new scenario) |
| `probe.cache.stale` | n/a (new) | 6.17 ms | n/a (new scenario) |
| `probe.worker.cold` | n/a (new) | 59.09 ms | n/a (new scenario) |
| `session.remote-read` | 115.47 ms | 93.69 ms | 1.23x |
| `store.summaries.1000` | 1.69 ms | 1.86 ms | 0.91x |
| `store.update` | 1.61 ms | 1.85 ms | 0.87x |
| `taskboard.ledger.trim` | 0.17 ms | 0.17 ms | 1.02x |
| `taskboard.launcher.build` | 16.81 ms | 29.98 ms | 0.56x |
| `taskboard.target.parse` | 1.45 ms | 1.47 ms | 0.99x |
| `worker.frame.large` | n/a (new) | 10.12 ms | n/a (new scenario) |
| `agents.shell.quote-join` | n/a (new) | 29.75 ms | n/a (new scenario) |
| `agents.text.bound` | n/a (new) | 58.59 ms | n/a (new scenario) |
| `agents.ssh.probe` | n/a (new) | 13.19 ms | n/a (new scenario) |
| `agents.ssh.start-status` | n/a (new) | 111.18 ms | n/a (new scenario) |

Scenario count verified by `node benchmarks/ssh/run.mjs --list`: 23 scenarios. Honest notes on this snapshot:
- `session.parse.6k` and `session.parse.12k` still measure 4.61x and 7.31x versus the 2026-12-18 baseline, and `session.slice.page` stayed around 0.08 ms. Pure-append tail projection on top of this now runs through `createSessionJsonlProjector` (measured separately at ~42-55x compute speedup in `benchmarks/ssh/perf-tail-projection.mjs`, which exercises 1- and 10-turn append deltas rather than full cold parses).
- `probe.worker.steady` median here is 0.10 ms (unrounded 0.0965 ms) versus the 95.62 ms one-shot baseline probe (~991x resident steady-state speedup on this fixture).
- `taskboard.launcher.build` measured 29.98 ms (0.56x versus 16.81 ms old baseline) after stricter input validation/quoting hardening; this regression against the old unhardened builder is recorded as-is. `store.summaries.1000` and `store.update` also sit slightly slower than the 2026-12-18 numbers (~0.9x), within the same single-digit millisecond range.
- Several later hot paths have dedicated interleaved A/B scripts in `benchmarks/ssh/` rather than appearing in the 2026-12-18 baseline table: `perf-worker-cache.mjs` (worker cache startup ~3.1-3.2x), `perf-sftp.mjs` (directory put/get ~5.00x/6.18x under simulated RTT), `perf-taskboard-poll.mjs` (~3.86-7.39x poll), `perf-agents-log.mjs` (~3.57x small log finish), and the `worker.frame.large` interleaved A/B above (41.9x median). TCP_NODELAY on loopback OpenSSH and engine channels measured much larger RTT drops on specific channel RTT paths (~175x/857x on engine channel RTT samples in Batch 1).

