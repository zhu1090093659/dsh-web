# Agent Note: Auto-open Squad live when a subagent starts

Status: implemented

## Problem

Squad live (`team-live.tsx`) can already list conversation subagents alongside squad runs ([Show conversation subagents in the Squad live sidebar tab](2026-12-22-team-live-subagent-runs.md)), but a user watching a normal conversation had to discover and open the right-sidebar tab by hand when `subagent` children began working. Operators also differ on whether background panel changes may pop open at all, and an always-open-on-any-change rule would fight users who close or collapse the panel while subagents are still running.

## Decision

The plugin's host `Config` gains `autoOpenTeamLive` (`z.boolean().default(true).volatile()`): on by default so the requested auto-popup works out of the box, volatile so toggling it never reloads the row. `AgentsSettingsCard` renders it as a second `BooleanField` beside `announceToAgent` in the existing `web-ui.plugin.item` card under Web Extensions → Web Plugins, bound through the same `bindSettingsForm` entry form (`dsh-agents` namespace / `web-ui-agents` aggregate row) so card edits and the running listener share one `ConfigForm<AgentsSettings>`.

`createAutoOpenTeamLiveController` (`src/client/auto-open-team-live.ts`) mounts under `ctx.inject(['sidebarRightTabs'])` and `inner.inject(['sidebarRight', 'sessions'])` in `scope.effect`, so it only runs where Squad live's tab type is registered and cleans up on unload. It subscribes to `sessions.list`, optional `uiSession.sessionStatus`, and `sidebarRight.mounted`:

- Running membership follows the official `ui-subagent` rule (`statuses.get(id)?.running ?? summary.running`), using `collectSubagentRows` for pre-order descendant traversal with cycle, external and migration guards. A rising edge is an id in the current running set that was absent from the previous running set (new child or a continuable child starting another turn).
- Only the on-screen session (`sidebarRight.mounted.getSnapshot()`) is tracked. Session switches, initial mount and the first arrival of a previously missing `subagentCatalog` only record a baseline (and cold catalogs trigger one deduplicated `refreshProjections` per session, capped at 64). An empty loaded catalog (`subagentCatalog: []`) is already known, so the first real child spawned afterwards still triggers. Baselines update even while the switch is off or config is loading, so enabling mid-run or finishing config load never replays old runs.
- Config readiness is explicit: `resolveAutoOpenEnabled` returns `undefined` while a bound form is `loading` without a `value`, so a stored `false` cannot be pre-empted by default `true`. Once ready (or `unavailable` on an older host), it reads `value.autoOpenTeamLive`, then `base.autoOpenTeamLive`, then `true`. A missing settings surface falls back to `true`.
- Each qualifying rising edge schedules one coalesced `setTimeout(..., 0)` open per burst (tracked and cleared on session change and dispose). The deferred step re-checks switch enabled, `mounted` still equal to that session, at least one triggering subagent still running, and Squad live not already visible.
- Visibility and reveal use public `sidebarRight` methods: Squad live is considered shown when `isExpanded()` (when present) and `active()?.kind === TEAM_LIVE_KIND`. Otherwise, if `tabsIn(sessionId)` already lists a `TEAM_LIVE_KIND` tab, the controller calls `focus(existing.id)` and, only when `isExpanded() === false`, `openTabIn` (which expands the collapsed dock through pure store ops after `focus` has pointed `activePaneId` at the existing dock pane, avoiding cross-pane duplicate page tabs). New pages open via `openTabIn(sessionId, TEAM_LIVE_KIND)`. Neither `focus` nor `openTabIn` moves DOM keyboard focus in the official controller, so an editor composer keeps typing focus.

Copy ships in `zh`/`en` with `ru` mirrored in `dsh-i18n` (`settings.autoOpenTeamLive` and `settings.autoOpenTeamLiveHint`).

## Alternatives considered

Opening team-live on every `sessions.list` tick while any subagent is running was rejected because it would reopen or refocus the tab right after the operator deliberately closed or collapsed it. Diffing the running id set and doing nothing when Squad live is already active respects operator intent while still reacting to a continuable subagent's next turn.

Triggering from host `subagent` tool execution or `agent/created` push events was rejected because it adds a wire route and duplicates session identity mapping, whereas `sessions.list` plus `uiSession.sessionStatus` already streams catalog membership and live running flags to the client that owns the right sidebar.

Always calling `openTabIn(sessionId, TEAM_LIVE_KIND)` without `tabsIn`/`focus` was rejected because official page kinds are unique per pane, not per surface: a Squad live tab already open in a second split pane or float would gain a duplicate tab in the active dock pane.

Defaulting the switch to `false` was rejected because the operator explicitly asked for subagents to pop the Squad interface when running; a discoverable opt-out on the existing plugin card is the smaller path to the requested behavior.

## Consequences

Operators in a conversation see Squad live pop open as soon as a child starts working and stay in control afterwards: closing or collapsing it is not undone by token stream updates from the same child, and switching to a conversation with pre-existing running children does not surprise them. Both standalone (`dsh-agents`) and aggregate (`web-ui-agents`) settings rows work because the listener reads the exact same bound `ConfigForm` as the card. Coverage lives in `packages/dsh-agents/tests/auto-open-team-live.spec.ts` and `client-settings-card.spec.tsx`, and the `Config` property oracle in `pbt-agents-guards-wave.spec.ts` covers the new volatile default.
