# Agents plugin benchmarks

Reproducible local benchmarks for `packages/dsh-agents` and the four official Harness adapter packages. The seven scenarios use deterministic synthetic data and in-process fakes; they never read a real `~/.dsh`, contact a model or CLI, open a socket, or start a real subprocess.

## Run

```sh
pnpm bench:agents
node benchmarks/agents/run.mjs --list
node benchmarks/agents/run.mjs --filter=reader --iterations=11 --warmup=2
node benchmarks/agents/run.mjs --out=benchmarks/agents/baseline.json
node benchmarks/agents/run.mjs --compare=benchmarks/agents/baseline.json
node benchmarks/agents/interleaved.mjs --baseline=/path/to/dsh-web-at-5d6b9444c --current="$PWD" --rounds=5 --out=benchmarks/agents/after.json
```

## Method

- The runner transpiles the production TypeScript sources directly, performs scenario setup before measurement, and warms each scenario twice by default. It records every wall-clock sample with `performance.now()` and process-CPU sample with `process.cpuUsage()` and reports median and nearest-rank p95 for both. CPU time includes concurrent V8 work in the process, so it can exceed wall time.
- Scenario-specific correctness verification and SHA-256 checksums run outside the timed interval. Stable scenarios must return the same checksum on every unchanged iteration; comparisons also reject a checksum change against the baseline.
- Comparisons use the same scenario on the same machine and Node version. A checksum change fails the comparison. Timing ratios and 5% regression markers are diagnostic, not a standalone pass/fail gate: unrelated machine load moved identical live code from 6.771 ms to 16.362 ms during baseline development. Final performance acceptance uses interleaved baseline/current runs so both sides experience comparable load.
- A selected optimization target must reach at least 100x on median and p95 in the interleaved comparison, or record a concrete lower-bound counterexample. Other scenarios report their measured ratios. No result on one scenario is presented as a 100x speedup of the whole product.
- Model latency, network time, external CLI execution and real socket throughput are deliberately excluded. Their end-to-end costs require separate integration measurements.

## Scenarios

| Scenario | Production path and workload |
| --- | --- |
| `reader.ndjson.3mib.4k` | `NdjsonLineReader` frames one 3 MiB line split into 4 KiB chunks; excludes JSON parsing |
| `reader.ndjson.3mib.64k` | The same 3 MiB line in 64 KiB chunks, providing a large-chunk lower-bound control |
| `reader.ndjson.utf8-896k.4k` | Multibyte UTF-8 split across 4 KiB chunks, with exact decoded-byte verification |
| `reader.ndjson.small.20k` | 20,000 small JSON lines in 16 KiB chunks, guarding the many-line path |
| `prompt.team-context.2000` | `teamAgentsContextText` renders 50 squads x 40 members, duplicate-name fallback and 65 Harness profiles |
| `harness.live.serialize.16x300.stable` | `HarnessSessionManager.liveJson` serializes 16 unchanged 300-entry transcripts and reuses only byte-identical stable responses; excludes socket writes |
| `codex.profile.parse.7000` | `parseCodexProfileToml` parses 7,000 top-level keys and verifies the resulting projection |

The live fixture starts 16 sessions through the public manager API. That valid fixture depends on the admission-accounting fix in commit `5b47b0e2b75f`; the former implementation leaks successful `starting` reservations and prematurely evicts sessions.

## Baseline

[baseline.json](baseline.json) was recorded on Node v26.13.1, linux-x64, Intel Core i5-13500HX, at commit `5b47b0e2b75fc06cfacd7092953b84ddc0f9481e`.

| Scenario | Median | p95 |
| --- | ---: | ---: |
| `reader.ndjson.3mib.4k` | 136.253 ms | 165.893 ms |
| `reader.ndjson.3mib.64k` | 7.775 ms | 10.442 ms |
| `reader.ndjson.utf8-896k.4k` | 9.920 ms | 26.107 ms |
| `reader.ndjson.small.20k` | 4.486 ms | 6.826 ms |
| `prompt.team-context.2000` | 72.269 ms | 74.423 ms |
| `harness.live.serialize.16x300.stable` | 8.484 ms | 9.039 ms |
| `codex.profile.parse.7000` | 4.534 ms | 5.294 ms |

The size baseline is 28,198 lines from `wc -l` over git-tracked `src/**/*.ts`, `tsx` and `css` in the five packages: 26,823 in `dsh-agents` and 356 + 352 + 355 + 312 in the adapters. Generated synchronized copies, tests, documentation and `lib/` are excluded. The 50% target is a net reduction of at least 14,099 lines without deleting working behavior or weakening verification.

## Interleaved result

[after.json](after.json) pools five ABBA rounds of raw wall and process-CPU samples from the fixed `5d6b9444c` baseline and the integrated current tree. Every scenario retained its baseline checksum.

| Scenario | Wall median before -> after | Wall median | Wall p95 | CPU median | CPU p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `reader.ndjson.3mib.4k` | 123.792 -> 1.691 ms | 73.20x | 32.14x | 166.13x | 37.89x |
| `reader.ndjson.3mib.64k` | 7.905 -> 0.820 ms | 9.64x | 3.22x | 23.61x | 2.14x |
| `reader.ndjson.utf8-896k.4k` | 11.780 -> 0.909 ms | 12.96x | 13.41x | 36.03x | 8.43x |
| `reader.ndjson.small.20k` | 4.145 -> 2.095 ms | 1.98x | 3.17x | 1.96x | 2.71x |
| `prompt.team-context.2000` | 72.281 -> 1.565 ms | 46.18x | 34.84x | 36.54x | 18.07x |
| `harness.live.serialize.16x300.stable` | 15.435 -> 0.040 ms | 385.28x | 357.44x | 462.65x | 415.78x |
| `codex.profile.parse.7000` | 4.050 -> 3.939 ms | 1.03x | 0.95x | 0.97x | 1.05x |

Only the unchanged live-response path clears 100x on every reported wall/CPU median and p95 measure. Team formatting and NDJSON assembly retain their measured lower bounds; the reader scenarios exclude JSON parsing and are not an end-to-end 100x claim. The Codex parser was not optimized, and its near-unity ratios show the residual measurement noise.

The integrated tree has 27,713 production-source lines, a net reduction of 485 lines (1.72%) from the original baseline. The measured pruning changes remove 595 lines net (791 deletions and 196 insertions), while correctness and performance implementations offset 110 lines net. The remaining gap to the 50% target is 13,614 lines; the no-behavior-loss constraint therefore remains unmet rather than being satisfied by deleting product capabilities.

The suite is an explicit developer command rather than a shared-CI timing gate. Absolute timings vary with machine load; raw samples, environment metadata and output checksums remain available for audit.

## Audit ledgers

- [Historical defect inventory and PBT coverage contract](bug-fix-matrix.md), with complete [early](bug-fix-matrix-early.md) and [late](bug-fix-matrix-late.md) commit evidence.
- [Implicit invariant register](invariant-register.md), separating bounded proofs, inductive arguments, seeded PBT and visual proxies.
- [Production-source pruning audit](prune-candidates.md), including the measured gap to 50% and the product capabilities that must not be deleted under the no-regression constraint.
