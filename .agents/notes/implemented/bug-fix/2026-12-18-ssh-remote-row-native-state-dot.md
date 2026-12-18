# Agent Note: Native state dot on sidebar remote session rows

Status: implemented

## Problem

Remote session rows merged into the sidebar workspace list rendered a custom 7px amber pulsing dot (`.dot.dotSyncing`) for running sessions, while running local sessions right beside them rendered the official `StateDot` ongoing loader. Operators read the mismatched yellow blink as a separate non-native state, and archived or blank running remote sessions also showed the dot where native rows leave the leading slot blank.

## Decision

`RemoteSessionRow` renders the official `StateDot` from `@deepseek-ai/dsh-client-ui-primitives/client` in `css.sessionSlot` when `session.running && !session.archived && !session.blank`, with a `.visuallyHidden` `projects.session.running` label ("进行中" / "Running", ru mirrored in `dsh-i18n`) for screen readers. Idle, blank and archived rows render an empty slot, matching native `Rows.tsx` (`!row.archived && !row.blank && showStatus` with `showStatus = primaryStatus.state !== 'idle'`). The slot no longer sets `aria-hidden="true"` on the wrapper so the label reaches assistive technology, matching native `SessionStatusDots`.

Only the sidebar session row indicator changes. `.dot` / `.dotSyncing` CSS stays because the remote session view status header in `RemoteSessionView.tsx` still uses it, and `RemoteSessionSummary` wire fields are unchanged.

## Alternatives considered

Keeping the custom yellow pulse in the sidebar was rejected by the owner: adjacent local running rows already use the native spinner and mixing two motion languages for the same "running" fact is inconsistent.

Rendering `<StateDot state="idle" />` on idle remote rows was rejected: official `StateDot` `idle` paints a solid 6px core dot, and native `Rows.tsx` suppresses `StateDot` altogether on idle rows (`showStatus` false). Rendering it on every idle remote row would make remote rows noisier than local ones.

Rendering remote running status through `sidebar.session.row.leading` slot registration instead of editing `RemoteSessionRow` was not applicable: remote rows are drawn by this package's own `SidebarRemoteProjects` component, not by official `Rows.tsx`.

## Consequences

Running remote sessions in the sidebar now spin with the exact official loader at the native 16x20 slot geometry, and idle/blank/archived rows align identically with native local rows. Related row metadata layout stays in [SSH sidebar device row and local session metadata](2026-12-18-ssh-sidebar-device-row-and-local-metadata.md). Unit tests cover running/idle/archived slot contents and screen-reader labeling; no host restart is needed after rebuilding the client bundle.
