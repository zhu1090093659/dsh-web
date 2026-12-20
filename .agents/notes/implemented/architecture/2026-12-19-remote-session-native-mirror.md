# Agent Note: Remote sessions open through native DSH conversations via local live mirrors

Status: implemented

## Problem

Clicking a remote session in the sidebar mounted the bespoke `RemoteSessionView`, which rebuilt the conversation chrome, session panel, and message rows by hand. It could never match the native DSH UI used on the remote host: the session panel lacked the built-in Subagents and Jobs sections, subagent threads were unavailable, and rows such as the trigger notices added for subagent messages looked visibly different from the native conversation.

## Decision

`packages/dsh-ssh/src/remote-projects/mirror.ts` (`RemoteSessionMirror`) mirrors a remote session's durable log into the local DSH Host as a live local Session through the official `sessionData.create(header, { seed })` and `sessions.prepare/enter/announce` services. The parent log is fetched raw through the existing remote worker/one-shot script (`raw: true` returns the physical header and raw event lines; `afterSeq` returns only newer lines), then its `subagent/catalog` children are mirrored recursively the same way (bounded to 64 sessions and depth 4). Remote event seqs are preserved for the seed; live events appended from polling are mapped through recorded `segments`/`skippedSeqs` so surface replacements and `sourceEventSeqs` stay valid even when ignorable plugin records are skipped. A small `$DSH_HOME/dsh-ssh-mirrors.json` (0600) registry tracks mirror ids and counts so re-opening after a Host restart reattaches the persisted local session instead of duplicating it.

The client opens the mirrored session through the official `uiWorkspace.openSession(id)`, so the native conversation, session panel (environment, subagents, jobs, usage), and subagent thread navigation render without plugin UI. Mirror rows are hidden from the official sidebar while the remote row stays in the unified workspaces list. New remote sessions create an empty mirror shell in the local Host; the first prompt creates the remote session with the same id (`freshSession` on the host-turn bridge / headless SDK path). Native composer prompts, cancels, and subagent prompts are intercepted for mirror session ids at `remote.session` / `remote.subagents` and forwarded to the dsh-ssh Host mirror routes; the requestId is carried to the remote prompt and injected as the durable message `rpcId` when a fallback headless log omits it, so optimistic echoes reconcile. Mirror services also emit `api-session/status` so the native stop control follows the remote turn's running state. The previous bespoke view remains the fallback when the Host lacks mirror routes or an image prompt is used, and for the side-chat panel; the earlier trigger-row projections remain the fallback renderer.

## Alternatives considered

Attempting to mount official conversation components directly in the remote view was rejected: official session-scoped slots require a `SessionReference` owned by the local Session Controller, and the browser bundle purity gate forbids value-importing chat/sidebar packages.

Embedding the remote DSH Web UI was rejected: the remote host in this workflow is a desktop host without an HTTP endpoint, the web server forbids framing (CSP `frame-ancestors 'none'`), and the official web UI has no session deep link; authentication would also require the remote owner's login material.

## Consequences

Remote sessions now render through the same native conversation and session panel as local sessions, including subagent and background-job sections and child-session threads. The local Host stores mirrored sessions under their remote ids and cwd values; they are hidden from the sidebar but remain in local session storage until cleaned, and mirror rows are stateful only through the registry file. Live mirror polls every 2 seconds; image prompts and remote child continuation without the host bridge remain unsupported. Tests cover host mirror projection/append/re-attach, raw mirror reads, client native-open and prompt interception, and host-turn fresh/subagent operations; the mirror sequence was also exercised against the real local DSH session services with a real remote mac session log.

CLI harness sessions launched from the model selector or an `@` wake reuse this local live Session pattern for external CLI processes (fed by `agent/assistant-stream` frames and append-only events instead of remote log polling) and are recorded in [Launch squads, members and CLI harnesses from the model selector as native sessions](../feature/2026-12-20-agents-native-model-selector.md).
