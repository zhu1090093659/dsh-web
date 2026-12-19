# Agent Note: Sidebar remote session spinners follow live turn state

Status: implemented

## Problem

While a remote turn is streaming back through the remote session view ("实时回传中"), the matching sidebar session row showed no ongoing spinner even though the header dot was active. `RemoteSessionRow` only reads `RemoteSessionSummary.running` from the last device list snapshot, but the client learns a turn started before the remote projection cache checkpoints again (the cache writes on a throttled write-behind), and a new session row arrives from a forced device sync whose summary can still report idle. The sidebar therefore stayed blank for the whole streaming turn until a later 60-second refresh or turn completion.

## Decision

`RemoteProjectsController` mirrors the active session's live running state into the sidebar device summaries whenever that state changes: starting a prompt turn, receiving `turn_event` (including the freshly assigned session id), a failed or error turn, draft restoration after an upload failure, a disconnected stream while the session is already idle, and a durable snapshot failure all call a small `syncRunningToDevices` helper. When a stream drops while a turn is running, `RemoteProjectsController` keeps `running: true` instead of clearing the spinner (see [detached remote turn lifecycle decoupling](2026-12-19-ssh-remote-turn-transport-decoupling.md)). over the existing `syncSessionMetaInDevices` path. `applyDevices` reapplies `running: true` for the active streaming turn after any device sync result, so a lagging remote summary cannot clear the spinner mid-turn. Sidebar rows keep rendering the native `StateDot state="ongoing"` whenever `session.running` is true; no wire or protocol fields change.

## Alternatives considered

Deriving the spinner only inside `SidebarRemoteProjects` from `snap.activeSession.streamingTurn` was rejected as the sole fix: it would leave `RemoteDeviceSnapshot` summaries stale for other consumers and duplicate the running fact in two places, while a new session's row still needs the device sync to exist at all.

Calling `syncDevices({ force: true })` on every turn start was rejected: it forces an SSH probe round trip for each prompt and still races the remote projection cache's five-second write-behind, so the returned summary may say idle anyway.

Showing the spinner purely from `session.running` was the existing contract and is what [the native state dot decision](2026-12-18-ssh-remote-row-native-state-dot.md) relies on; the defect was stale data, not the indicator shape.

## Consequences

Starting or streaming a remote turn now makes its sidebar row show the native ongoing spinner immediately, keeps it through lagging device syncs, and clears it when the turn fails, errors, or completes (or watch confirms it settled); non-active sessions still depend on the remote summary's running flag. Tests cover an existing-session prompt turn and a first turn of a new draft with a lagging device summary, and assert the spinner clears on turn failure and completion.
