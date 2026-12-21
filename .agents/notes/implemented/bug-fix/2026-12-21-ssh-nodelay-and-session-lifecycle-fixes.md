# Agent Note: SSH TCP_NODELAY and reference-counted session read cancellation

Status: implemented

## Problem

Every SSH transport connection in `dsh-ssh` (pooled exec, jump hops and standalone PTY shells created through `connectChain` and `connectClient`) used ssh2's default socket settings, and ssh2 never calls `setNoDelay`. OpenSSH `sshd` already enables `TCP_NODELAY` on its side, so small request-response writes from the client paid a 40 ms delayed-ACK stall on the client side: a persistent `openExecChannel` ping-pong measured 41.156 ms median on loopback and `SshEngine.execStream` short commands measured 123.31 ms median.

Separately, `RemoteProjectsManager.readSession` deduplicated concurrent identical reads into one shared `task` and raced each caller's `AbortSignal` only against the wrapper Promise (`raceAbort`). The underlying worker or `execStream` transport never received a signal at all, so cancelling a read left remote work and retries running to completion. Passing an individual caller's signal directly into the shared task would introduce the opposite bug: one caller cancelling would abort the shared transport for every other caller sharing that read.

The right sidebar Git diff spans also render with `css['diff_' + kind]`. An earlier static unused-CSS cleanup deleted the five `.diff_*` rules because string concatenation hid them from plain-text class scans, leaving diff rows with undefined class names and no coloring.

## Decision

`connectClient` in `packages/dsh-ssh/src/engine/connection-pool.ts` calls `client.setNoDelay(true)` synchronously immediately after `client.connect(config)`, guarded by `typeof client.setNoDelay === 'function'`. `connect()` creates `this._sock` synchronously inside ssh2 (`client.js:290`), so calling `setNoDelay` after `connect` takes effect while calling it before `connect` is a silent no-op. The guard keeps custom non-TCP `sock` streams and test `Client` doubles that omit `setNoDelay` working. Because `connection-pool.ts` is the only `new Client()` site in `src`, every pooled, jump and PTY shell connection receives the setting.

`readSession` keeps its single-flight `inFlightSession` deduplication keyed by read parameters. Each shared `InFlightSessionEntry` owns an internal `AbortController` and a consumer reference count, with a `settled` flag updated when `task` settles. `consumeSessionTask` increments `consumers` on attach and releases once per caller on settle or caller abort; only when `consumers` reaches 0 while the entry is not yet settled (or when `invalidateAlias` or `dispose` explicitly aborts the entry) does the internal controller abort, which propagates into both `worker.requestEnvelope` and `engine.execStream`. A caller abort that leaves other consumers attached rejects only that caller with `operation aborted` and leaves the shared transport running. `entry.task` settles through handlers that always resolve, so late rejections after all consumers left never become unhandled rejections, and `inFlightSession` cleanup deletes only when the map still points at the same entry. Worker/execStream error handling in `executeSessionRead` already refuses fallback retries when `options.signal?.aborted` is true.

Unchanged `readSession` pages take their base `running` from `previousRunning` (passed by watch loops) with LRU/false fallbacks and refresh detached liveness best-effort on bridge-down before `reconcilePageRunning` as recorded in [remote session running state](2026-12-19-ssh-remote-orphaned-turn-liveness.md). Worker line framing follows [persistent remote worker](../architecture/2026-12-18-ssh-persistent-remote-worker.md), and shared SSH launch input guards follow [CLI harness subplugins](../architecture/2026-12-19-agents-cli-harness-subplugins.md).

The five `.diff_add` / `.diff_del` / `.diff_hunk` / `.diff_meta` / `.diff_ctx` rules are restored in `remote-projects.module.css`, and the dynamic-key requirement is recorded in `packages/dsh-ssh/AGENTS.md`.

## Testing

`tests/transport-lifecycle-pbt.spec.ts` covers randomized out-of-order mixed raw/gzip worker frames across random byte boundaries including multi-byte UTF-8 and 2 MiB payloads, exact 64 MiB character-cap and cap+1 boundaries including the pending newline, `TCP_NODELAY` socket application against the in-process SSH server with real command execution, refcounted abort behavior across worker and `execStream` transports for single/shared/all-abort/invalidate patterns, and randomized watch polls with an evicted LRU cache on unchanged pages. `tests/harness-session-transport-pbt.spec.ts` runs 240 randomized `openSsh` env-key and argv cases including real `/bin/sh` value round-trips and pre-mkdir rejection assertions. `tests/remote-projects-ui.spec.tsx` asserts Git diff spans render distinct non-empty CSS module classes. Same-machine interleaved benchmark results for `worker.frame.large` are recorded in `benchmarks/ssh/README.md` (41.9x median end-to-end framing and decode ratio on an 8 MiB frame).

## Alternatives considered

Calling `client.setNoDelay(true)` before `client.connect(config)` was rejected: ssh2 assigns `_sock` inside `connect()`, so `setNoDelay` sees `undefined` and silently does nothing (measured 82.152 ms versus 82.166 ms default on a non-NoDelay test server).

Passing each caller's `AbortSignal` directly into the deduplicated `executeSessionRead` task was rejected: two concurrent callers share one transport request under `inFlightSession`, and one caller aborting would kill the shared read for all of them. Refcounted internal cancellation preserves deduplication and only cancels unused transport work.

Closing the `RemoteProbeWorker` channel on a single request abort was rejected: the channel is shared by up to 64 concurrent requests, so closing it would reject unrelated healthy requests. Remote-side worker cancel messages are left to a protocol-level change.

Suppressing all `running` changes on `unchanged` polls in `pollWatch` was tried during verification and reverted: it broke orphan liveness convergence when the host bridge dies without log changes (`0ad28c35b` regression test timed out). Reconciling `unchanged` pages from `previousRunning` plus liveness probe preserves both guarantees.

Restoring `.diff_*` rules without a regression test or dynamic-key rule was rejected: the rules were already deleted once by a static unused-CSS scan, so the UI test pins non-empty distinct span classes and AGENTS records the concatenated-key rule.

## Consequences

Loopback persistent-channel round-trip RTT against real OpenSSH `sshd` drops from 41.156 ms to 0.048 ms median (857.4x) and `execStream` short-command median drops from 123.31 ms to 4.24 ms (29.1x) on this machine; against a server that also leaves Nagle enabled client-side only still removes half of the 40 ms stalls. TCP_NODELAY changes only packet coalescing delay, never byte order or SSH semantics, and requires no restart of remote hosts. Aborting the last waiting caller now cancels underlying remote read transport instead of letting remote reads finish unread, while host teardown and alias invalidation also abort in-flight reads. Batch commit and restart load notes follow root runtime rules; client bundle rebuild updates GUI styles after page refresh.
