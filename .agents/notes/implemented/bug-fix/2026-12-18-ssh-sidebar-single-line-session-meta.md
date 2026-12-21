# Agent Note: SSH sidebar single-line session metadata

Status: implemented

## Problem

The session metadata introduced by the [device row and local metadata decision](2026-12-18-ssh-sidebar-device-row-and-local-metadata.md) reserved a second line under native themes and raised every branch-bearing official row to 50px. Hiding the local hostname by default removed noise but not the lost height, so dense workspace lists still showed only a few conversations per page. The plugin's own SSH remote rows also used a 50px two-line layout with an absolutely positioned metadata anchor.

## Decision

Local metadata is inserted after the title as a shrinkable inline flex item in every theme. It has no theme-specific selector, absolute position, padding override, or fixed row height. The metadata line clips overflow and ellipsizes its labels; local metadata is capped at 38% of the row and remote metadata at 40%. The title keeps priority with a `min(50%, 112px)` width floor; metadata shrinks and ellipsizes first, so a long branch never collapses the title. The official title, timestamp, and hover actions keep their original flex slots, so native, Claude Style, and compact Claude rows retain the shell's own heights. `showLocalDeviceName` stays an opt-in volatile setting, default `false`, and toggling it updates the existing inline item without remounting the row.

SSH remote rows render title, inline metadata, and relative time in one centered 28px flex line. The absolute `.sessionMetaAnchor` wrapper is removed; the branch and SSH host alias remain direct inline children of the row.

This decision partially supersedes the native secondary-line portion of the [earlier metadata note](2026-12-18-ssh-sidebar-device-row-and-local-metadata.md). The fragment-based device selector, opt-in local hostname, server-side metadata collection, and plugin ownership of the injected local metadata remain unchanged.

## Alternatives considered

Keeping native two-line rows while hiding the local hostname still taxes every Git-backed row with a second line. The density complaint remains whenever the branch is present, which is the common case in a workspace list.

Removing metadata entirely would restore density but sacrifice the at-a-glance branch and remote host context. A bounded inline item keeps that information when there is room and degrades through ellipsis when the title needs space.

Overlaying metadata on the title line or absolutely positioning it avoids extra height only by risking overlap with long titles, timestamps, and hover actions. It also depends on theme-specific pixel offsets that the shell does not guarantee.

Letting metadata keep its full 38%/40% cap while the title absorbs the remaining width was the first implementation. In a roughly 200px sidebar a long branch leaves the title only two or three characters, so the title now has a width floor and metadata yields first.

## Consequences

Every visible local and remote session row stays on one line, so more conversations fit in the sidebar. Long branches, device labels, or titles share the available width, with a readable title floor; metadata yields first and never pushes the timestamp or actions out of the row. Truncated metadata keeps its full value in a tooltip.

The local metadata mount still owns only its `aria-hidden` decoration and restores the row on unmount. Remote rows now render metadata as a direct child instead of an absolutely positioned overlay. Focused sidebar UI tests pin the direct-child placement, live hostname preference, and stylesheet invariants against a second line or 50px row height.
