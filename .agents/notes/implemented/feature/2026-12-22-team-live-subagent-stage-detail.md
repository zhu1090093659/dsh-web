# Agent Note: Open subagents in an in-panel stage-note detail view

Status: implemented

## Problem

Conversation subagent rows in Squad live navigated away to the child session and closed the right sidebar, unlike Squad member rows that expand an in-panel detail. The first in-panel attempt listed every tool call with raw arguments and outputs, plus mandate headers and host guidance text, which buried the stage-level text a user actually wants to follow while a subagent is working. Without the optional `dsh-pet` service, subagent rows also fell back to a flat colored initial block.

## Decision

Partially supersedes the click-navigation decision in [Show conversation subagents in the Squad live sidebar tab](2026-12-22-team-live-subagent-runs.md); catalog traversal, `subagents` snapshot deduplication and bounded `refreshProjections` remain unchanged. Clicking a non-external subagent card now selects `selectedSubagentId` and renders an in-panel `SubagentDetailView` instead of calling `openSession` (external rows remain non-interactive). The detail keeps an explicit Open full session button (`faces.openSession(row.id)`) and a back button that returns to the subagent list.

`SubagentDetailView` obtains its transcript through `SubagentSessionRetainer` bridged onto `SessionFaces.subagentSessions` from `ctx.sessions.retain` (`session-faces.ts`). While the detail is mounted it retains a durable `SubagentAddress` (`row.parentId ?? leadSessionId` for `parentSessionId`, `row.id` for `childSessionId`, catalog mode `one-shot`/`continuable`/`unknown`, never `external`) with reference source `agentsTeamLive` and default connection, subscribes to `binding.eventSource` and `binding.session`, and releases the reference and unsubscribers on unmount or back navigation.

`subagent-history.ts` folds the event window into stage text only: `user/message` instructions (`user` or `agent-message` sources with result-delivery guidance blocks, `Agent ... sent a message:` prefixes, `dsh-mandate-v2` fences and `Role:` lines stripped), `progress_update` tool messages (`title: message` when titled), `assistant/message` text blocks (reasoning blocks excluded), transient `assistant/live-chunk` text-delta chunks merged per attempt, and `turn/end` error or abort notices. Ordinary tool calls and results never become timeline rows; open non-progress tool names surface only as `runningToolName` for the current-action headline while `session.running` is true. History paging uses `session.loadOlder()` when `hasMore` is set.

Subagent cards reuse `MemberAvatar` with portraits assigned from `assignPetPortraits` (`petCatalog` seeds) when `dsh-pet` serves `/api/pet/pets`; without pet portraits they render a tinted, bordered `BotGlyph` fallback badge instead of a label initial, alongside summary count cards and status pills. Copy ships in `zh`/`en` and `ru` in `dsh-i18n`.

## Alternatives considered

Keeping direct session navigation via `faces.openSession(row.id)` was rejected again by user feedback: it replaces the Lead conversation and closes the right panel instead of showing process beside the conversation like Squad members.

Rendering every tool call and result in the in-panel timeline was rejected by user feedback after a live check: users follow stage-level progress text rather than per-tool raw arguments and outputs. Filtering to `assistant/message` text alone was also insufficient because models on some routes report stage summaries through `progress_update` calls and plain text turns.

Pairing portraits with `dsh-claude-style` mascot packs to fill missing pets was declined: `dsh-pet` is an optional provider and mascot-pack internals belong to another plugin, so the styled bot fallback owns the no-pet presentation.

## Consequences

Users can watch a running subagent's stage text beside the Lead conversation without losing sidebar context or navigating away, and leave the detail to stop its history stream. Opening full session navigation is an explicit secondary action. Tests live in `packages/dsh-agents/tests/subagent-history.spec.ts` and `packages/dsh-agents/tests/team-live-subagents.spec.tsx`.
