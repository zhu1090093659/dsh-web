# Agent Note: Agents plugin benchmark baseline

Status: implemented

## Problem

The `dsh-agents` package and its four official Harness adapters had no dedicated reproducible performance baseline. Claims about 100x optimization, non-regression and a 50% production-source reduction therefore had no common measurement surface. The task-board and SSH suites establish useful local precedent, but their scenarios do not exercise the agents roster, persistent-session live views, native protocol framing, or Codex profile parser.

## Decision

Add `benchmarks/agents/` and the `pnpm bench:agents` command. The standalone runner transpiles production TypeScript with the workspace compiler, uses deterministic synthetic fixtures, performs setup outside the timed interval, and records raw samples, median, nearest-rank p95 and output checksums. Correctness verification and checksums run outside the timed interval. Seven initial scenarios cover NDJSON framing at small and large chunk sizes, split UTF-8, many-line input, 2,000-member Team roster construction, unchanged 16-session live serialization and 7,000-key Codex TOML parsing.

The comparison contract is the same scenario on the same machine and Node version. `--compare` reports wall and process-CPU median/p95 speedups and rejects checksum changes. Timing markers are diagnostic rather than a standalone gate because unrelated load materially moved identical code during development; final acceptance uses interleaved baseline/current runs. A selected 100x target must meet that threshold for median and p95 in the interleaved comparison or retain a concrete lower-bound counterexample. One fast scenario is not evidence that the whole product is 100x faster. Model, network, external CLI and socket costs are not silently removed from an end-to-end claim; they are outside these controlled scenarios and require separate integration evidence.

The recorded baseline is `benchmarks/agents/baseline.json`, summarized in `benchmarks/agents/README.md`. The [historical defect ledger](../../../../benchmarks/agents/bug-fix-matrix.md), [invariant register](../../../../benchmarks/agents/invariant-register.md) and [pruning audit](../../../../benchmarks/agents/prune-candidates.md) use the same frozen source scope; seeded PBT and visual proxies are not counted as completed formal proofs. `interleaved.mjs` pools raw samples from ABBA baseline/current process ordering and rejects checksum drift. The size denominator is 28,198 `wc -l` lines over git-tracked production TypeScript, TSX and CSS in the five packages; generated synchronized copies, tests, documentation and build output are excluded.

Constructing the valid 16-session live fixture exposed a separate admission-accounting defect: successful starts did not release their `starting` reservation. The owning Harness architecture note records the invariant and the seeded public-API regression property; the baseline is captured at the fix commit `5b47b0e2b75fc06cfacd7092953b84ddc0f9481e` so the fixture no longer depends on premature evictions.

## Baseline

On Node v26.13.1, linux-x64, Intel Core i5-13500HX, the median / p95 samples are: `reader.ndjson.3mib.4k` 136.253 / 165.893 ms, `reader.ndjson.3mib.64k` 7.775 / 10.442 ms, `reader.ndjson.utf8-896k.4k` 9.920 / 26.107 ms, `reader.ndjson.small.20k` 4.486 / 6.826 ms, `prompt.team-context.2000` 72.269 / 74.423 ms, `harness.live.serialize.16x300.stable` 8.484 / 9.039 ms and `codex.profile.parse.7000` 4.534 / 5.294 ms.

The final five-round ABBA comparison is `benchmarks/agents/after.json`. Stable live serialization reaches 385.28x wall median / 357.44x wall p95 and 462.65x CPU median / 415.78x CPU p95 with an unchanged checksum. Team context reaches 46.18x wall median and retains its measured formatting lower bound; snapshot-safe NDJSON framing reaches 73.20x wall median / 32.14x wall p95 for the 3 MiB 4 KiB case and does not claim end-to-end 100x. The other reader paths improve without a material regression, and the untouched Codex parser stays near unity. Final production source is 27,713 lines: 485 lines net below baseline, leaving a 13,614-line gap to the no-behavior-loss 50% target.

## Alternatives considered

Running through Vitest Bench would couple results to test transformation and reporting and would not provide this repository's standalone before/after JSON contract. The existing task-board and SSH standalone runner pattern is reused instead, with p95, process-CPU and checksum additions.

Measuring only whole external CLI sessions would mix provider latency and process scheduling with plugin work and could not isolate an algorithmic improvement. The suite measures named production seams and states exactly which costs are excluded.

Measuring only isolated helpers would miss the manager-plus-serialization path. The live scenario composes the real session manager with in-process transports and drivers and includes response serialization; future route and native-mirror scenarios should retain similarly explicit boundaries.

Counting every file present on disk would include git-ignored synchronized copies and overstate the source baseline by 2,568 lines. Only git-tracked production source counts toward the deletion target.

## Consequences

Performance and size claims for these packages must cite rerunnable artifacts rather than estimates. The suite is not a shared-CI wall-clock gate because runner load can move absolute timings; raw samples and environment metadata accompany each result. Adding or changing a production hot path requires adding an equivalent scenario and preserving its output checksum contract.
