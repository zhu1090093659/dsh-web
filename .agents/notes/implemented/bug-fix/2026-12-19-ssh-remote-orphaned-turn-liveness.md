# Agent Note: Remote session running state follows host bridge liveness

Status: implemented

## Problem

A remote session that was mid-turn when its remote DSH host stopped (or when a fallback headless turn was aborted) left an open turn in its session log and projection cache. The local plugin read `running` only from that open turn, so the sidebar spinner, the "实时回传中" session header, and the composer stop button stayed stuck even though the remote DSH host was not running. Clicking stop sent `cancel-session`, which failed with `remote DSH host is not running` and showed the error banner without clearing the running state, and the client kept treating the session as running so new prompts were queued instead of sent.

## Decision

The remote probe verifies the host-turn socket with a `hello` request before reporting `hostTurnAvailable`, so a stale socket file no longer advertises a live bridge. `RemoteProjectsManager` records the owning session id on each active local turn and resolves session running as open turn AND (a local active turn owns the session OR a live detached remote runner owns the session OR the device snapshot does not report the host bridge unavailable). Live detached runners are discovered from `$DSH_HOME/dsh-ssh-turns/*/status.json` with a pid liveness check via `buildActiveRemoteTurnsCommand`, cached per alias for five seconds on successful probes only (failed probes conservatively preserve existing running state) and refreshed before reconciling pages or syncing open sessions on bridge-less devices ([detached remote turn lifecycle decoupling](2026-12-19-ssh-remote-turn-transport-decoupling.md)). That resolution applies to `readSession` pages (including cached and unchanged reads), device-sync session summaries, and watch polling. When a host-bridge call (`cancel`, `fork-side`, or a failed host prompt attempt) reports the bridge unavailable, the manager marks the snapshot unavailable and clears non-local running summaries immediately.

Watch polling re-evaluates liveness on every poll even when the session file is unchanged and emits a `running: false` delta when liveness resolves idle, so the client clears the session header, composer stop button, and sidebar spinner. Unchanged `readSession` pages compute their base `running` from the caller's last known `previousRunning` (then parsed LRU, then false) and run best-effort `refreshDetachedRuns` when the bridge is unavailable followed by `reconcilePageRunning` without early-returning on probe failure, so an evicted or unpopulated LRU cache never flips a still-running session to idle while bridge-loss and detached-run reconciliation still applies. Watch entries also hold an `AbortController` aborted by `stopWatch` and passed into `readSession`, and deduplicated in-flight `readSession` tasks carry an internal `AbortController` shared by reference count: an individual caller abort only releases its own wait, and the underlying worker or `execStream` transport is aborted only when the last consumer releases or `invalidateAlias`/`dispose` aborts the entry. An active local fallback turn keeps its session running until it ends or aborts, after which the orphaned log turn settles idle.

## Alternatives considered

Keeping the existing open-turn-only rule was rejected: a dead writer process leaves the session permanently marked running in the UI and blocks new prompts.

Clearing running purely in the client when `cancel-session` fails was rejected: it would only recover after a failed cancel and the next stale snapshot or delta would set running true again. The sidebar summary would remain stale as well.

Marking every open turn idle whenever the host bridge is unavailable was rejected: a fallback headless turn runs without the host bridge, so active local turns must keep the session running.

## Consequences

Remote sessions whose host stopped mid-turn settle to idle without the session file changing; a failed cancel still shows the host-not-running error banner but the stop button and spinner clear on the next watch poll. Sidebar summaries from device sync reconcile as well. A remote DSH host that never exposes the host-turn socket (for example Windows or a host without this plugin) is treated as having no live host turn, so turns running only in that host's own GUI read as idle; a local fallback turn still reads as running while active. Tests cover hello liveness, the orphaned-turn watch delta, and a fallback turn staying running while active then settling idle after cancellation. Rebuilding the client bundle and restarting the DSH host load the change.
