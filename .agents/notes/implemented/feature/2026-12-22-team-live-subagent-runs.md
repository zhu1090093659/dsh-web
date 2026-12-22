# Agent Note: Show conversation subagents in the Squad live sidebar tab

Status: implemented

## Problem

The Squad live right-sidebar tab (`team-live.tsx`) used to render only squad runs launched from the Agents page. A normal conversation that spawned subagents through the `subagent` tool showed the empty state ("这里还没有小队运行") even while the official Session panel popover listed running subagents under 子智能体, so users could not observe or open those subagent runs from the right sidebar.

## Decision

`TeamLiveConnected` always subscribes to `teamSource.watch(sessionId)` independently of whether a squad `RunRecord` exists, using a per-effect cancellation flag that ignores late deliveries after a session switch or unmount and never re-subscribes when only `runId` changes. Switching `sessionId` also resets selected member and fold state. Harness live-session polling remains gated on `runId`.

`SquadTeamSource` keeps `SquadTeamSnapshot.rows` as direct children only so Squad views and their fixtures are unchanged. A ready snapshot additionally carries optional `subagents` (`SubagentActivityRow`): pre-order reachable descendants collected from `projectionsBySession` `subagentCatalog` values with a root-seeded `visited` set, stopping at `external` entries and `migration-required` branches. Labels resolve as `label`, then summary `title`, then `name` (for continuable/external modes) or the short session id; running flags come from `byId` (`false` for `external`), and `activeSince` comes from `subagentTiming.active.since`. Snapshot equality compares `subagents` too so timing or activity changes invalidate even when catalog array references stay identical.

When `watch` starts (and on later catalog arrivals), `catalogTeamSource` subscribes to the session list first and then requests `refreshProjections` only for watched or missing-catalog non-external session ids that have not been requested yet, deduplicated in a per-watch set capped at 32 ids, with synchronous throws and rejected promises swallowed so the local subscription survives. `bridgeSessionFaces` wires this optional callback from `ctx.sessions.refreshProjections` and omits it when the service does not expose one.

In the UI, subagents not already represented by Squad member `sessionId`s render as subagent rows (never a synthetic Lead member or fabricated squad duration): running subagents appear under Happening now with live elapsed time, other subagents stay visible without folding when no subagent is running, and `external` rows render as non-interactive elements. Clicking a non-external subagent row opens an in-panel stage-note detail (superseding the original direct-navigation click decision; see [Open subagents in an in-panel stage-note detail view](2026-12-22-team-live-subagent-stage-detail.md)), with full-session navigation kept as an explicit button inside that detail. Without a squad run and without subagents, the existing empty state remains (its hint now mentions both squad runs and subagents). Copy ships in `zh`/`en` with `ru` mirrored in `dsh-i18n`.

## Alternatives considered

Synthesizing a `RunRecord` or Lead `TeamLiveMember` and folding ad-hoc subagents into `buildTeamLiveModel` was rejected because it fabricates a coordinating Lead and run elapsed time, weakens `run` typing across `DetailView` and history helpers, and hides non-squad subagents whenever a historical squad run exists on the same session.

Flattening nested descendants into `rows` with a `parentId` filter was rejected because traversal `visited` ordering could drop a direct child visited earlier through another branch and risked polluting Squad member matching by label.

Opening an in-panel subagent detail view on row click was rejected at the time because the panel only holds catalog metadata and no transcript stream; direct session navigation matches the official subagent activity `goto` behavior and avoids inventing a thin timeline. Later partially superseded by [Open subagents in an in-panel stage-note detail view](2026-12-22-team-live-subagent-stage-detail.md), which subscribes to the child's live event stream on demand.

## Consequences

Normal conversations with subagents show a live subagent view in Squad live that stays in sync with `sessions.list`, and Squad runs also surface additional non-squad subagents without duplicating members. Non-squad sessions do not start Harness live polling. Cold-start projection reads issue at most one bounded batch of `refreshProjections` calls per watched session. Coverage lives in `packages/dsh-agents/tests/team-live-subagents.spec.tsx` and `packages/dsh-agents/tests/subagent-history.spec.ts` (zero-baseline `test-standards` rules), alongside existing Squad live tests.
