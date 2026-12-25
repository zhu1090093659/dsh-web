# Agent Note: Keep remote board resets inside the frame budget

Status: implemented

## Problem

A paired phone could open sessions but the Tasks tab only showed `board-unavailable`. The real host ledger was 13.7 MB and the remote adapter duplicated all task rows in both `snapshot.tasks` and top-level `tasks`, while each row also retained GitHub's cached issue body. A reset could not fit a 10 MiB protocol frame, so the client had no cards to render.

## Decision

`dsh-task-board-remote` now serializes a bounded task view. Each integration value is shallow-copied without its own `remoteBody` property; titles, prompts, team payloads, executions and all other fields stay intact. The host object and browser snapshot are never mutated. A reset sends rows once: a connection that declares `delta.v1` reads `tasks`, and a connection without it reads `snapshot.tasks`. Delta comparisons and the `board.apply` response use the same projected rows.

The current ledger produces a 9,868,723-byte delta reset and a 9,903,214-byte legacy reset (9,903,188 bytes for apply), all below `MAX_FRAME_BYTES`. If even the projected answer is still too large, `board-unavailable` remains the honest answer; no pagination or compression capability is added.

## Alternatives considered

Changing the host task-board projection would remove data the browser needs for its source pane, so the deletion belongs only in the remote adapter. A new paged method would help even larger boards but expands the protocol and both mobile clients; this fix first removes redundant bytes without changing capabilities or minor. Raising the frame cap or compressing only this response was rejected as a broader protocol change.

## Consequences

The reset shape for legacy clients no longer duplicates rows beside the snapshot; both Android and iOS already fall back from `snapshot.tasks` to `tasks`. Without `delta.v1`, old clients receive only the snapshot. Clients that declare the capability receive only `tasks`. The active host must reload the rebuilt plugin for the phone to see the fix. Boards whose projected rows exceed the hard frame cap still cannot load and keep the documented refusal.
