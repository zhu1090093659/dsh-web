# Agent Note: PBT kernel synchronous predicate guard and branch/source-preserving shrink

Status: implemented

## Problem

The repository micro-kernel `shared/testing/pbt.ts` had three gaps that could silently weaken property tests or fail to shrink counterexamples. First, `forAll` typed its predicate as returning `void | boolean` but at runtime treated any Promise return value as non-`false` success; an `async` callback passed by mistake reported `passed: runs` immediately while its assertions ran later as detached promises (and rejections became unhandled rejections instead of test failures). Second, `arb.map` and `arb.oneOf` exposed no `shrink` at all, so counterexamples built through mapping or union combinators never shrank. Third, a naive combinatory shrink without source/branch tracking stops after one level (values produced by a previous shrink call are not outputs of `generate`, so they were absent from lookup tables), and `integer.shrink` would spin forever on `NaN` (`Math.trunc(NaN) !== 0`).

## Decision

`forAll` checks each predicate result: if it is a thenable (object or function with a `then` property), `forAll` immediately attaches a no-op `.catch(() => undefined)` to consume any rejection and returns a sentinel error that bypasses the shrink loop and is thrown synchronously with a message explaining that async code must be driven by an explicit awaited loop. `arb.map` keeps a bounded ring of the last 512 `{ source, mapped }` pairs, registers new pairs inside `shrink` as it yields mapped candidates, and skips candidates for which the mapper throws; this composes recursively through nested `map` chains. `arb.oneOf` records each generated value's originating branch index in a `WeakMap` for object values and a bounded `Map` (cleared at 4096 entries) keyed by `typeof value + ':' + String(value)` for primitives, registers that same branch index for every candidate yielded by `shrink`, and only calls that originating branch's `shrink`. `arb.integer` `shrink` returns immediately for non-finite values.

## Testing

`scripts/pbt-kernel.test.mjs` (run by `pnpm test:scripts` via Node's built-in `node:test`, importing `shared/testing/pbt.ts` directly) verifies deterministic pass reports, synchronous throw on resolved/rejected/value-dependent thenables with zero `unhandledRejection` events, source-first mapping shrink to minimal `{ value: 20 }` across multiple shrink rounds, skipping mapper-throwing shrink candidates to reach minimal `36`, branch-valid `oneOf` shrink to `{ tag: 'num', n: 0 }` or `{ tag: 'str', s: '' }` across 40 seeds, overlapping primitive branches, non-finite integer shrink safety, and nested `map`/`oneOf` counterexample determinism. Full `test:scripts` passes (576 pass, 1 skip, 0 fail).

## Alternatives considered

Making `forAll` async and awaiting predicate promises was rejected: it would change the public return type from `PropertyReport` to a Promise and silently break the 7,700+ existing synchronous callers that ignore the return value (their `forAll` assertions would become floating promises).

Giving `oneOf` generic cross-branch shrinking (shrinking `value` through every branch's `shrink`) was rejected: branch-specific shrinkers can throw on foreign shapes or loop on non-numbers, and shrink could cross type/branch boundaries instead of staying branch-valid.

Storing source/branch lookup in `WeakMap` only without registering shrink-produced values was rejected after tests proved it halts shrinkage after one round for mapped object counterexamples.

## Consequences

Existing synchronous callers see unchanged behavior (a repository scan found zero existing `forAll` calls passing an async callback). Bugs in test code that pass `async` to `forAll` now fail immediately with an actionable error instead of reporting false greens. Properties using `arb.map` and `arb.oneOf` now shrink counterexamples to minimal branch/source values. New property tests for asynchronous invariants must use `createPrng(seed)` loops with explicit `await`. Related machine enforcement is recorded in [Business test discipline as machine-enforced gates](2026-09-16-business-test-discipline-gates.md).

Follow-up wave record: [2026-12-21-ssh-pbt-wave-and-coverage-strata](./2026-12-21-ssh-pbt-wave-and-coverage-strata.md) applies these kernel rules to the K01-K20 property wave.
