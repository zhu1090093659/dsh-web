# Agent Note: Incremental append-only session JSONL projector

Status: implemented

## Problem

Both Host fallback parsing (`raw-zstd` local decode path in `manager.ts`) and remote session projection parse the full JSONL text on every append: a 16.52 MB log with 48,000 items takes ~163 ms per full parse in the benchmark. A growing session appending one turn (about 98 lines) therefore paid O(total log size) JSON parsing and object projection on every poll. A naive suffix-only re-parse cannot match `parseSessionJsonl` because the parser accumulates open-turn state, turn maps, cumulative token stats, tool indexes, retry/command maps, todos and title/model fields, and an unterminated last line can later be extended into different JSON.

## Decision

`session-parser.ts` keeps `parseSessionJsonl` and `sliceSessionPage` signatures and behavior unchanged and adds `createSessionJsonlProjector(options): SessionJsonlProjector` (`parse(text)` and `reset()`). Both full parsing and incremental parsing execute the **same** `ParserState` + `feedSessionChunk` + `buildSessionResult` loop code, eliminating dual-implementation drift.

The incremental cursor commits only complete newline-terminated lines (`committedEnd = lastIndexOf('\\n') + 1`). A trailing line without a newline is fed speculatively and then rolled back via an undo log (scalar snapshot, reverse Map set/delete restoration, in-place restoration preserving original item/toolCall/subCall references, array length restoration) without advancing `committedEnd`, so half-written JSON, an unterminated JSON object later extended, CRLF, and EOF-with/without-newline match full parsing exactly.

Pure append is detected self-containedly via `nextText.length > lastText.length && nextText.slice(0, lastText.length) === lastText` (native `slice` + `String::Equals` memcmp is ~2.4 ms on 18 MB strings vs ~12-16 ms for V8 `startsWith` CSA loops and up to ~46 ms when flattening ConsStrings, while mathematically equivalent for all UTF-16 code units including lone surrogates). Any rewrite, compaction, truncation, identical or shorter text resets and re-feeds full text, then resumes incremental mode on subsequent appends. Returned `ParsedSessionLog` snapshots never mutate after later `parse` calls: item mutation sites call `markDirty` first, `ensureTurn` uses copy-on-write, and `buildSessionResult` returns `publishedItems.slice()` re-cloning only dirty/new item `toolCalls`/`subCalls` trees.

Host `manager.ts` stores `projector` on its `CachedParsedSession` LRU entry and reuses it for `raw-zstd` local parsing with the default tool/text limits, so projectors are bounded and reclaimed by the existing LRU entry/byte budget. (The remote `parsedCache` projector reuse is wired together with single-source parser embedding.)

## Testing

`tests/session-tail-incremental-pbt.spec.ts` (5 `it` cases, fixed-seed PRNG loops, pure synchronous, zero wall-clock assertions, all `toStrictEqual`) verifies: hundreds of randomized multi-turn JSONL streams cut into random append segments matching fresh `parseSessionJsonl` with `toStrictEqual` on every step; non-append rewrites/compactions/truncations falling back to identical full parse; `sliceSessionPage` parity over random windows; deep `Object.freeze` on earlier snapshots proving later parses never mutate prior results; EOF partial-line completion/CRLF/dirty-suffix cases. `session-tail-incremental` plus `remote-session-parser`, `session-parser-pbt`, `session-parser-context-pbt`, `counterexample-fixes`, `bugfix-pbt-recent-fixes` and full `dsh-ssh` suite (74 files, 668 tests) pass.

`benchmarks/ssh/perf-tail-projection.mjs` measures on a 16.52 MB / 48,000-item / 1,000-turn base log (3 warmup + 20 measured rounds, `deepStrictEqual` verified outside timing on all 20 rounds): appending 1 turn full re-parse median 163.58 ms vs incremental 2.99 ms median (**54.78x**), appending 10 turns 183.01 ms vs 4.35 ms (**42.04x**). Results recorded in [benchmarks/ssh/README.md](../../../../../../benchmarks/ssh/README.md).

## Alternatives considered

Re-parsing only from the start of the last open turn was rejected: a single long turn containing tens of thousands of streaming events would still re-parse nearly the entire file.

Unrolling a second hand-written incremental parser was rejected: it would duplicate 600+ lines and immediately drift from the canonical parser. Sharing one `ParserState` loop guarantees equivalence by construction.

Using `startsWith` for prefix check was rejected after measuring V8's character loop cost on 16-18 MB strings; `slice` equality uses native `memcmp` and is exact.

## Consequences

Pure-append projections become tens of times faster on large logs with bounded undo overhead for one trailing unterminated line. Non-append log rewrites/compactions pay one full re-parse and self-heal on subsequent appends. Memory for a cached projector holds the last text string reference (bounded by LRU entry and byte caps on Host and `PARSED_CACHE_LIMIT` on remote). Changes are in the host bundle and embedded worker script; user restart of DSH service is needed for host reload and new remote script hash triggers clean worker cache reinstall. Related worker framing and caching decisions are recorded in [ssh-persistent-remote-worker](2026-12-18-ssh-persistent-remote-worker.md).
