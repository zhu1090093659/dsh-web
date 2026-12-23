# Agent Note: Remote session native-parity UI

Status: implemented

## Problem

Remote SSH sessions were rendered by a bespoke transcript view that drifted from the local DSH conversation: an optimistic prompt stayed visible beside its durable user message, process groups and footers did not match native turn structure, and the header had no session panel or right-sidebar entry. Users lost the native environment/usage surface and the right sidebar (files, side chat, git, clues, tasks) when working in a remote session.

## Decision

Project richer session facts in `session-parser.ts` (the single source module, transpiled at build time into the embedded remote script; see [SSH remote parser single source](../architecture/2026-12-21-ssh-remote-parser-single-source.md)): turn boundaries and end reasons/errors, `todo/write` snapshots, full token-usage buckets, per-call start time and completion state, nested `tool/ptc-dispatch` subcalls, retry lifecycle, slash-command lifecycle, context source kinds, and turn-error/max-token items. Pages and delta frames carry `turns`, `todos`, and `contextWindow`; watchers emit a delta when turns or todos change even without new transcript items.

The remote session view mirrors native conversation chrome: a header with title/device chip, session-panel toggle (environment, changed files, usage, activity), refresh/terminal controls, and a right-sidebar toggle; per-turn process blocks that collapse to duration/state and an activity summary while keeping expandable step/tool/tool-input detail; one aggregated footer per turn with copy, usage breakdown, and time; context/compaction/retry/command/turn-error rows; markdown inline-code file mentions and tool file links open the right sidebar. During a live turn the optimistic user echo is hidden as soon as a matching durable `user/message` arrives.

The remote right sidebar provides a native-style guide and tabs backed by remote data: Files (SFTP directory listing via `/ls`, file preview/edit through `GET/POST /api/dsh-ssh/projects/file`), Side chat (host bridge `fork-side` forks an `origin: 'side'` session through the remote `sessionController`, rendered with a child controller in the panel; on controllers exposing `forkSession` it runs `forkSession` with a `latest-started` cut, `origin: 'side'`/`parentSession` meta and inbox/todo/plan/goal cleanup hooks, and on older controllers falls back to `fork` with `origin: 'side'` — see [DSH 0.3.0-rc.4 and 0.4.0-alpha.1 dual-generation compatibility](../bug-fix/2026-12-23-dsh-0.4-alpha.1-compat.md)), Git (read-only `GET /api/dsh-ssh/projects/git` status/diff), Clues (context injections and referenced files), Tasks (projected `todo/write` list), and More (terminal, refresh, SSH manager). File read/write resolves `realpath` and refuses paths outside the session working directory with a 1 MB text bound.

## Alternatives considered

Reusing the native right sidebar or conversation views directly would require a local `SessionReference` bound to a native Session and would need DSH source changes; this repository forbids modifying DSH checkouts and the browser bundle purity gate forbids value-importing chat/sidebar packages.

A read-only placeholder right sidebar would not restore native functionality; remote-backed files, git, todos, and clues are implementable through existing SSH exec/SFTP paths without changing host trust assumptions.

Pointing native right-sidebar tabs at a local mirror path would operate on the wrong filesystem; every action must resolve paths on the remote device.

## Consequences

Remote hosts must ship the updated plugin and restart their DSH host for the new file/git/side routes and richer projection to be active; older hosts still render, with the client grouping turn-less items at user boundaries and showing route errors for absent capabilities. All new routes share the existing connection/loopback fence. File writes are limited to the session working directory.

Unit suites cover parser projection, route scripts against a local temp repo, host-bridge side fork, UI dedupe and header/right-sidebar flows; live GUI inspection confirmed the remote header, session panel, right-sidebar guide, files tree, and composer stats.

Opening an existing remote session or starting a new one now prefers the native local mirror path in [Remote session native mirror](../architecture/2026-12-19-remote-session-native-mirror.md); the bespoke view described here remains the fallback and the side-chat surface.
