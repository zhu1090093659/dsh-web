# Agent Note: SSH PBT wave, anti-fake-PBT rules and three-strata verification scope

Status: implemented

## Problem

Audit Section 1.4 and Section 4 found that only M=27 of N=205 independent defect roots (13.17%) had non-trivial property-based or exhaustive model tests, while several tests labelled PBT were vacuous: testing StringDecoder or path.basename without touching SUT, generating identical constant heartbeat strings, asserting weakly enough for undefined-return mutants to pass, or losing shrink in pbt.ts and passing async predicates that resolved immediately. Separately, 11 roots are type/SDK/gate level (where tsc and dependency/AST gates are the right proof) and 29 roots are pure CSS/viewport layout where jsdom has no geometry.

## Decision

After kernel hardening in 437425cdd and 7943d059d, implement PBT in three explicit strata confirmed by the user rather than forcing forAll onto every root:

- Stratum 1 logic roots: non-trivial properties or deterministic exhaustive models bound to real exported SUTs, with independent reference oracles and, for all wave PBTs, two explicit negative-control mutant assertions inside each `it` so CI re-verifies non-vacuity on every run. Generators explicitly mix boundary trigger shapes (empty string, whitespace-only, leading dash, 0/negative/MAX_SAFE_INTEGER, hex and scientific notation strings, CRLF, multi-byte Unicode via escape sequences, long strings) and custom Arbitrary values provide shrink. Async properties use createPrng seeded for-loops with await, never async forAll callbacks.
- Stratum 2 type/contract roots (class a): covered by `pnpm typecheck` (tsgo), `pnpm runtime-deps:check`, family-host-dependencies and family-dsh-engines tests, and `packages/dsh-task-board-ssh/tests/contract-surface-pbt.spec.ts` AST alignment checks (DshSshService optional openChannel and DshSshChannel on* disposer types).
- Stratum 3 pure CSS roots: pure geometry helpers such as computeSidebarMenuFrame keep forAll tests; DOM/CSSOM rules checked in jsdom and lightningcss export checks; 8 high-value geometry roots covered by real CDP viewport scenes in `benchmarks/ssh/css-geometry-properties.mjs` (see 2026-12-21-ssh-css-cdp-geometry-property-scenes.md).

K-card wave implementation used 8 parallel test-only subagents writing disjoint new files with src edits owned by Lead. All 20 spec cards K01-K20 are covered: K01, K03-K07 in pbt-menu-and-lifecycle-wave.spec.ts; K08, K09, K11 in pbt-tunnel-and-pool-wave.spec.ts; K10, K12, K13 in pbt-stream-terminal-sftp-wave.spec.ts; K14, K18, K20 in pbt-store-and-summarize-wave.spec.ts; K16, K17 in pbt-mount-image-mirror-wave.spec.ts; K15 in pbt-core-pure-wave.spec.ts; K02 was already covered by session-parser-context-pbt.spec.ts and K19 by detached-cancel-marker-pbt.spec.ts plus remote-scripts-hardening-pbt.spec.ts. pbt-host-and-adapters-wave.spec.ts and pbt-agents-guards-wave.spec.ts cover non-K-card module roots. Five weak legacy PBT sites named by audit 1.4 were also repaired in commit 5a261c566.

## Testing

Exact programmatic counts over test files newly added between baseline bd8d95738 and the code commit at measurement time (computed with git diff --diff-filter=A, splitting on literal it( title starts; propCount counts it bodies invoking forAll( or createPrng():

- New test files: 25. Total it cases in them: 217, of which 153 it bodies directly invoke forAll( or createPrng( (the remainder are deterministic boundary/exhaustive matrices or jsdom trace scenario tests in the same files).
- K01-K20 spec cards: 20/20 mapped to running test files. All 8 wave files passed vitest, test-standards --check and oxlint --deny-warnings, and their packages passed tsgo --noEmit (full monorepo gates run at final Lead acceptance).
- New counterexamples found by PBT oracles and fixed in src during this wave: HostStore file cache missing inode identity on equal-size equal-mtime atomic rename (fixed in 83c94e4be with regression PBT in pbt-store-and-summarize-wave.spec.ts) and gateHarnessDraft silently dropping the allowed __proto__ env key via plain object assignment (fixed in 6b62b1bab with regression PBT in pbt-agents-guards-wave.spec.ts). Audit C-01..C-25 closure is tracked row by row in benchmarks/ssh/invariant-register.md (23 of 25 fixed including C-18/19/20 in 963527a0d and C-11 pinned in f957ccf11; C-16 retained as a documented shared-multiplexer protocol trade-off; C-21 recorded honestly as an unconfirmed model-only abstraction).

New test files and exact counts:

| Test file | Total it cases | its with forAll( or createPrng( |
| --- | ---: | ---: |
| `packages/dsh-agents/tests/harness-log-fetch-pbt.spec.ts` | 4 | 1 |
| `packages/dsh-agents/tests/harness-session-transport-pbt.spec.ts` | 1 | 1 |
| `packages/dsh-agents/tests/harness-ssh-process-pbt.spec.ts` | 6 | 1 |
| `packages/dsh-agents/tests/pbt-agents-guards-wave.spec.ts` | 14 | 14 |
| `packages/dsh-ssh/tests/channel-pool-guards-pbt.spec.ts` | 11 | 3 |
| `packages/dsh-ssh/tests/detached-cancel-marker-pbt.spec.ts` | 2 | 1 |
| `packages/dsh-ssh/tests/mirror-official-invariants-pbt.spec.ts` | 9 | 4 |
| `packages/dsh-ssh/tests/pbt-menu-and-lifecycle-wave.spec.ts` | 15 | 15 |
| `packages/dsh-ssh/tests/pbt-mount-image-mirror-wave.spec.ts` | 15 | 15 |
| `packages/dsh-ssh/tests/pbt-store-and-summarize-wave.spec.ts` | 15 | 15 |
| `packages/dsh-ssh/tests/pbt-stream-terminal-sftp-wave.spec.ts` | 14 | 14 |
| `packages/dsh-ssh/tests/pbt-tunnel-and-pool-wave.spec.ts` | 15 | 15 |
| `packages/dsh-ssh/tests/read-session-abort-refcount-pbt.spec.ts` | 3 | 3 |
| `packages/dsh-ssh/tests/remote-scripts-hardening-pbt.spec.ts` | 17 | 2 |
| `packages/dsh-ssh/tests/session-parser-context-pbt.spec.ts` | 3 | 2 |
| `packages/dsh-ssh/tests/session-tail-incremental-pbt.spec.ts` | 5 | 4 |
| `packages/dsh-ssh/tests/sftp-parallel-pbt.spec.ts` | 8 | 1 |
| `packages/dsh-ssh/tests/terminal-close-invariants-pbt.spec.ts` | 4 | 2 |
| `packages/dsh-ssh/tests/transport-lifecycle-pbt.spec.ts` | 5 | 2 |
| `packages/dsh-ssh/tests/worker-cache-startup-pbt.spec.ts` | 4 | 1 |
| `packages/dsh-task-board-ssh/tests/contract-surface-pbt.spec.ts` | 4 | 2 |
| `packages/dsh-task-board-ssh/tests/launcher-process-pbt.spec.ts` | 6 | 2 |
| `packages/dsh-task-board-ssh/tests/pbt-core-pure-wave.spec.ts` | 15 | 15 |
| `packages/dsh-task-board-ssh/tests/pbt-host-and-adapters-wave.spec.ts` | 15 | 15 |
| `packages/dsh-task-board-ssh/tests/poll-tick-pbt.spec.ts` | 7 | 3 |

## Alternatives considered

Claiming machine-verified 100 percent PBT coverage of all 128 c roots and 10 d roots purely from aggregate it counts would be dishonest: some individual root sub-splits from the 205-root taxonomy remain pinned by targeted sample tests rather than a dedicated property, and this note states that explicitly instead of inflating a pass count. Forcing PBT into all test files or deleting legacy sample tests wholesale was rejected because test-standards and behavior regression safety favor additive properties plus surgical repair of the named fake tests.

Running historical commit-override checkout loops in CI for every property was also rejected as slow and fragile; permanent per-it negative-control mutant assertions run on every CI invocation and fail immediately if an oracle becomes vacuous.

## Consequences

Every K-card spec K01-K20 now has executable regression properties, wave properties verify their own non-vacuity on every CI run, and benchmarks/ssh registers record calibrated evidence rather than inflated PBT tags. Related: [2026-12-21-pbt-kernel-shrink-and-async-guards](./2026-12-21-pbt-kernel-shrink-and-async-guards.md) and [2026-12-21-ssh-css-cdp-geometry-property-scenes](./2026-12-21-ssh-css-cdp-geometry-property-scenes.md).
