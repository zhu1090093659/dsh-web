# Agent Note: Remote session subagent messages project as trigger rows

Status: implemented

## Problem

Remote SSH sessions project the remote session log through `session-parser.ts` and the embedded `remote-scripts.ts` script, and every non-human `user/message` became a `context` item. Messages the remote agent receives from subagents — `agent-message` relays, `subagent-settled` notices, and `team-message` or background `tool-jobs` triggers — therefore collapsed into the generic "Context injection" row. The preview showed only the raw source kind `agent-message` or the one-line settle summary, the subagent stop reason and sender session/name were discarded, and the right-sidebar Clues list counted these notices as injected context. A real remote session with 20 subagent notices showed no titled subagent message rows at all.

## Decision

Session parsing and projection — `packages/dsh-ssh/src/remote-projects/session-parser.ts` (single source, transpiled at build time into the remote script in `remote-scripts.ts`; see [SSH remote parser single source](../architecture/2026-12-21-ssh-remote-parser-single-source.md)) — classify the trigger source kinds the native chat client recognizes (`agent-message`, `team-message`, `subagent-settled`, `goal`, `schedule`, `webhook`, `tool-jobs`, `cordis-host-runner`) as a new `trigger` item kind, and preserve source metadata on `context` (`senderSessionId` from the first non-empty string among `senderSessionId` and `senderId`, `senderName` from the first non-empty string among `senderName` and `label` — an empty `senderName` falls back to `label` rather than short-circuiting — plus non-empty `stopReason`, `provider`, `form`, `name` and `summary`, and non-empty `changes[].action`; `nonEmptyString` in `session-parser.ts` applies this rule without trimming for both Host and remote (identical code), and `model` is omitted when absent instead of serialized as null, pinned by differential tests in `remote-scripts-hardening-pbt.spec.ts` and `session-parser-context-pbt.spec.ts`). Other non-human source kinds remain `context`.

`RemoteSessionView.tsx` renders a `trigger` item with the same icons and localized titles the native `TurnTriggerNodeView` uses, including the stop-reason titles for `subagent-settled` (`completed`, `aborted`, `error`, `max-tokens`, `refusal`, unknown or missing) and the GitHub/webhook distinction; the one-line summary previews the row and the full durable text renders in the expandable body. Trigger items stay out of the right-sidebar Clues list because it lists `context` items only. This partially extends the row inventory recorded in [Remote session native-parity UI](../feature/2026-12-18-remote-session-native-parity-ui.md), which stays the owner for the overall remote conversation chrome.

## Alternatives considered

Keeping every non-human message as `context` and special-casing titles inside `ContextRow` was rejected: the right sidebar would still treat subagent notices as clues, and the item kind would not express native trigger semantics.

Showing trigger rows expanded by default was rejected: the native client keeps them collapsed with a title and summary preview, and expanding every long subagent closing message would flood the timeline.

## Consequences

Remote sessions show subagent, team, and job notices as titled trigger rows with a summary preview and full text on expand, matching the local conversation wording; `agent-message`, `subagent-settled`, `tool-jobs`, and future `team-message` notices no longer appear as generic context injections. The change adds an item kind; older remote projections that already return `context` still render as before until the next read re-projects the log. Tests cover host and embedded projection metadata plus remote UI titles and expansion.
