# Agent Note: SSH sidebar device row and local session metadata

Status: implemented

## Problem

With `dsh-ssh` enabled, the sidebar New Session row put the device selector on a second line and pushed it past the row edge (#2140). The official `.newSessionRow` is a single flex row whose new-session button and action-slot contributions share the width as siblings. The plugin action wrapped both in a full-width vertical container, so the button no longer filled the row and the selector could not shrink into it.

The local session metadata of #2141 also escaped the owning row layout. It forced a 50px row height and absolutely positioned metadata for every theme. Official local rows are 32px high and Claude Style uses 28px, or 24px in compact mode, so the title, metadata and timestamp overlapped. Local rows also always repeated the local device name, with no way to turn it off, while the official title already identifies the session on the current host.

## Decision

The sidebar action HOC returns a fragment: the official new-session button and the SSH device trigger remain flex items of the official row, with only `display: contents` slot elements between them. Trigger sizing, label content and dropdown structure are owned by [2026-12-19-ssh-sidebar-device-menu-ux](2026-12-19-ssh-sidebar-device-menu-ux.md), which partially supersedes the earlier 120px cap, count text and fixed 28px height here: the trigger now shows one scope label with a `flex: 0 1 auto` flex basis and a row-stretched height. Under the Claude Style theme, where additional row buttons are forced to icon-only squares, a selector-scoped override keeps this trigger shrinkable with its icon, optional dot, label and chevron laid out inline at their normal sizes. Other plugin buttons and the official button are untouched.

`showLocalDeviceName` is a host configuration field, default `false`, exposed as a volatile setting. The local device label appears only when it is enabled; the Git branch is always shown and remote rows continue to show their SSH host alias. The client passes the live preference into the metadata mount, which re-renders its existing line on change without remounting the row or clearing its branch.

Metadata is inserted immediately after the title. Under the native theme it keeps its compact secondary line, with layout selectors scoped to `body:not([data-dsh-claude-style])`. Under Claude Style it is an inline flex item after the title, limited to 38% of the row and ellipsized; it is neither absolutely positioned nor allowed to set a fixed row height. The official title keeps its own truncation and the timestamp and hover actions stay in their original flex slots, so 32px native rows, 28px Claude rows and 24px compact Claude rows keep their height. The native secondary-line layout described in this paragraph is superseded by [single-line sidebar session metadata](2026-12-18-ssh-sidebar-single-line-session-meta.md): every theme now keeps metadata inline and remote rows are compacted to one line as well.

## Alternatives considered

Keeping the wrapper as `display: contents` would restore sibling layout but leave an unnecessary DOM boundary that is invisible to layout yet still visible to selectors and assistive technology. Returning a fragment matches the slot contract directly.

Hiding all local metadata under Claude Style would avoid overlap, but would remove the branch at a glance and still require a decision about local and remote rows. Bare inline text has the same trade-off as the native secondary line: the title and timestamp lose space. A shrinkable inline item preserves the information when space allows and degrades visually to an ellipsis when it does not.

Forcing the native absolute metadata treatment into Claude Style would require guessing and overriding that theme's row height and hover-action layout. Keeping the existing explicit scoped overrides for the selector is narrower: Claude Style's general rule for extra row buttons stays authoritative for every other plugin.

Showing the local hostname by default would preserve the previous output, but it repeats information already known from the active local host and consumes title space. Opt-in display keeps local rows focused on the useful Git branch while retaining the hostname for operators who want it.

## Consequences

The trigger sits at the right edge of the New Session row with the same stretched height and matching hairline border as New Session, never covering its button, and stays usable at narrow widths by shrinking its single label; measured trigger and menu geometry is recorded in [2026-12-19-ssh-sidebar-device-menu-ux](2026-12-19-ssh-sidebar-device-menu-ux.md). The Fragment sibling DOM contract and the Claude Style labeled-layout override remain governed here and covered by unit tests and package typecheck.

Local rows now show no device label by default. Existing users who want the previous local hostname display can enable `showLocalDeviceName` in plugin settings; the change is applied live to rendered rows. The later [single-line metadata change](2026-12-18-ssh-sidebar-single-line-session-meta.md) also compacts remote rows to one line. The metadata mount still observes official session and projection updates, and removing it restores the row and releases the preference subscription.
