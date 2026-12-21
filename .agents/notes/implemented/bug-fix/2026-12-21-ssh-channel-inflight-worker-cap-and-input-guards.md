# Agent Note: SSH openChannel in-flight conservation, worker cap and input guards

Status: implemented

## Problem

Several engine- and input-level resource and parsing invariants were broken under adversarial timing or inputs. First, `openExecChannelCommand` only resolved the Promise passed to `withClient` on stream `close`/`error` or `client.exec` failure: on the 15s open timeout or on `AbortSignal` abort it rejected the outer promise or closed the stream locally without resolving that inner Promise, so `withClient`'s `finally` never decremented `record.inFlight`. With a silent remote peer, `inFlight` stayed 1 forever, pinning a pooled TCP connection against idle reclamation (`channel.closed` also stayed false on abort). Second, `RemoteProbeWorker.requestEnvelope` checked `pending.size >= 64` only before `await this.ensureChannel()`, so concurrent cold-start callers all passed the pre-check while awaiting startup and then all inserted into `pending` (measured 200/200 writes past a cap of 64). Third, `ExecChannel` subscriptions (`onData`/`onStderr`/`onError`/`onClose`) never offered a disposer and `dsh-task-board-ssh`'s `contract.ts` omitted `openChannel` and `DshSshChannel`. Fourth, smaller input guards drifted: `parseJumpSpec` accepted `2e1`/`0x16` via `Number()`, `privateKeyError` lacked a `^` anchor and did not trim before testing, and `validateHostPayload` allowed host names starting with `-` to reach `proxyCommand` `%h` expansion as options. Separately, `settleInner` originally used a manual `settledInner` flag that latched before `innerResolve` was assigned if timeout fired during `acquire`, leaking the late `inFlight` slot again (caught and fixed in review).

## Decision

In `openExecChannelCommand`, a `settleInner()` helper calls and clears `innerResolve` without a separate latch flag, relying on native Promise `resolve()` idempotence; the `fn` executor also resolves directly if `closed` or `signal.aborted` is already true when it starts (covering `openTimeout` firing while `withClient` awaits `acquire`). `settleInner()` runs on stream `close`/`error`, `exec` error, `openTimeout`, `onAbort` and `runner.catch`. On abort after opening, `finish(null)` marks `closed` and notifies close listeners once (without triggering error listeners), best-effort signals/cleans the local stream, and never calls `client.end()` on the shared pooled client. `on*` methods return idempotent disposers and type their return as `void | (() => void)` across `ExecChannel`, `DshSshService` `DshSshChannel` and `dsh-task-board-ssh`'s `contract.ts` (which now also restates `DshSshChannel` and optional `openChannel?` so older `dshSsh` services without `openChannel` still satisfy the type).

`requestEnvelope` keeps its fast pre-check and repeats `disposed` and `pending.size >= 64` checks immediately after `await this.ensureChannel()` inside the synchronous section that assigns `nextId` and calls `pending.set`, rejecting overflow with the unchanged message `too many pending remote worker requests`. `parseJumpSpec` requires non-empty port text to match `/^\d+$/` before converting to a number in `1..65535`. `privateKeyError` trims input and matches `/^-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/`. `validateHostPayload` and `HostStore.update` reject `host.trim().startsWith('-')` with `host must not start with -`.

## Testing

`tests/channel-pool-guards-pbt.spec.ts` covers pool `inFlight` conservation under abort and open timeout (including timeout during a pending `acquire` where the late record's `inFlight` still drops to 0), idempotent listener disposers, cold-start 200-concurrent worker requests admitting exactly 64 (`pending` returns to 0), jump port lexical PBT, `privateKeyError` anchor PBT and host leading-`-` create/update refusals. `dsh-task-board-ssh` `tests/contract-surface-pbt.spec.ts` uses compile-time `Equals` assertions plus TypeScript AST printer normalization of `service.ts` and `contract.ts` (via `node:fs` text reads, no cross-package `src` import) to assert `DshSshChannel` and `DshSshService` type shapes match and stay mutation-sensitive. Existing `connection-pool`, `invariants-concurrency`, `invariants-stream`, `engine`, `store`, `service` and full `dsh-ssh` / `dsh-task-board-ssh` suites pass.

## Alternatives considered

Calling `client.end()` on open timeout or abort was rejected: pooled `Client` instances are shared across concurrent execs and channels, so ending the socket would kill unrelated in-flight requests.

Changing `on*` return types to a strict `() => void` was rejected: existing `void`-returning fake channel implementations in tests are not assignable to a function returning a function. `void | (() => void)` preserves assignability.

Rejecting user names starting with `-` as well was deferred: the existing baseline PBT generator (`host-validation-pbt.spec.ts`) explicitly generates `-`-leading user strings and asserts they pass. Host names are rejected unconditionally.

Making `openChannel` required in `contract.ts` was rejected to keep `contract.ts` compatible with older `dsh-ssh` services and existing test fixtures that construct `DshSshService` without `openChannel`.

## Consequences

`openChannel` timeout and cancellation now free their connection-pool in-flight slot promptly without disturbing other users of the shared SSH connection; callers that want listener cleanup can call the returned disposer when `typeof off === 'function'`. `dsh-task-board-ssh` and other `dshSsh` consumers gain typed `openChannel` and `DshSshChannel` definitions (via `openChannel?` optionality for backward compatibility). Inline PEM private keys with leading junk lines, scientific-notation jump ports, and `-`-prefixed hostnames (including PATCH updates) are rejected with explicit validation errors. Worker cold-start bursts never exceed 64 pending requests. Changes are in the host bundle and require the user to restart the DSH service to take effect; remote hosts need no upgrade. Related worker invariants are recorded in [ssh-persistent-remote-worker](../architecture/2026-12-18-ssh-persistent-remote-worker.md).
