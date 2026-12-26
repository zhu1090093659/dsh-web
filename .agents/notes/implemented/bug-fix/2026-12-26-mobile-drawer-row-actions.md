# Agent Note: Mobile drawer dismiss for row actions and popup surfaces

Status: implemented

## Problem

The `dsh-web-all` compat layer installs `installMobileSidebarDismiss` (`packages/dsh-web-all/src/client/index.ts`) on the shell `frame` to fold the mobile drawer on narrow viewports (`(max-width: 767.98px)`, without `data-windows-titlebar`, and without `data-mobile-nav`). Two tap paths fold that drawer or swallow its input when they should stay local:

1. **Session row actions folded the drawer and discarded their own menu.** Issue #1716 exempted `projectRow` `rowActions` except its trailing new-session button, but `sessionRow` `rowActions` still fell through to the session-selection branch and queued `requestAnimationFrame(() => toggle?.click())`. First-party `ContextMenuButton` (`ui-context-menu` `Button.tsx`) stops propagation only in bubble-phase React handlers, while the compat listener is a native capture-phase `click` listener on `frame`; on the next frame `ui-layout` `AppFrame` applies `inert` to the collapsed `sidebarCol`, so the `⋯` menu or quick-action result flashes and disappears.
2. **In-frame menus and dialogs were treated as outside underlay taps.** A non-portaled `role="menu"`, `[data-menu-popup]` or `role="dialog"` rendered inside `frame` outside `sidebar` (for example in `data-shell-overlay` or an inline `Menu` popup) matched the `!sidebar.contains(target)` branch, which calls `event.preventDefault()`, `event.stopPropagation()` and folds the drawer, cancelling the control the operator tapped.

## Decision

Keep `installMobileSidebarDismiss` as a capture-phase `click` listener on `frame` (it folds the drawer on true outside taps without activating the conversation underneath, while the official `data-sidebar-mask` and the CSS `::after` dimming keep their layer contract), and narrow what folds it so only navigation and genuine outside taps dismiss the drawer:

- **Menu and dialog surfaces never trigger drawer dismissal.** Immediately after the `data-mobile-nav` guard and before the outside-drawer branch, `target.closest('[role="menu"], [role="dialog"], [data-menu-popup]')` returns without cancelling or folding. Menus and modals portaled to `document.body` already sit outside `frame` in native DOM propagation and never reach this listener; the guard also covers inline popups and overlay-layer dialogs inside `frame`.
- **Session row `rowActions` stay open; row labels fold.** When `target.closest('[class*="sessionRow"]')` matches, any tap inside `target.closest('[class*="rowActions"]')` returns immediately. First-party `Rows.tsx` puts the `contextMenu.button` `⋯` trigger and the `sidebar.workspaces.session.row.action` slot (pin, archive) in that strip; none of them opens a session, whereas tapping the title or status area outside `rowActions` still queues the next-frame fold.
- **Group row `rowActions` fold only on the trailing non-menu button.** `projectRow` taps outside `rowActions` keep returning early because they toggle `aria-expanded` in place. Inside `rowActions`, a tap queues the fold only when `button = target.closest('button')` is `actions.querySelectorAll('button')`'s last button and `!button.hasAttribute('data-context-menu-trigger')`. In `ui-workspace` `Rows.tsx`, a real workspace renders `[⋯, +]` and the ungrouped bucket (`workspaceMenuTarget === undefined`) renders only `[+]`; testing `data-context-menu-trigger` instead of button count folds on `+` in both shapes and never folds on a lone `⋯`.
- **All viewport and shell eligibility guards are unchanged.** The handler still skips `data-windows-titlebar` and non-matching `matchMedia('(max-width: 767.98px)')` windows, yields to `data-mobile-nav` (`dsh-web-mobile`), ignores the `sidebar-toggle` button itself, requires `data-dsh-part="sidebar-entry"` or `role="treeitem"` for in-sidebar fold paths, and checks `!frame.hasAttribute('data-sidebar-collapsed')` inside the animation frame before clicking `toggle`.

## Testing

`packages/dsh-web-all/tests/responsive-contract.spec.ts` carries `operator using session or group row actions keeps the mobile drawer open until navigation` and `operator clicking menu or dialog surfaces does not trigger outside-drawer dismissal`, using first-party DOM shapes (`div[role="treeitem"]` rows, `data-context-menu-trigger` buttons with `<svg>` children, `rowQuickActions` quick buttons, lone-`+` and lone-`⋯` groups, and an in-frame `[data-shell-overlay]` dialog). With `src/client/index.ts` temporarily reverted to `HEAD` and the new tests kept, both new tests fail (`2 failed / 22 passed`, drawer folded on `⋯` and in-frame dialog click `defaultPrevented`); with the fix restored the package suite passes 73/73 together with `tsgo --noEmit` and the `tsdown` build.

Live Web GUI verification at `http://127.0.0.1:3080` (profile `web` linking this checkout's `packages/dsh-web-all`, served bundle confirmed to contain the new guard, real Chromium driven through browser tools with CDP `Emulation.setDeviceMetricsOverride` 390×844 touch emulation held open on one persistent CDP WebSocket so Chromium did not reset it): opening via `shell.leading` and tapping a visible session row `⋯` produced `drawerOpen: true`, `menuCount: 1` on a `role="menu"` outside `frame`, and a non-inert sidebar; `Escape` closed the menu (`menuCount: 0`) with `drawerOpen: true`; tapping a group label kept `drawerOpen: true`; tapping outside on `[data-sidebar-mask]` folded the drawer (`drawerOpen: false`). Overrides were cleared and the temporary tab closed afterwards.

## Alternatives considered

- **Make `installMobileSidebarDismiss` a no-op.** Rejected because session-row selection folding and outside-tap dismissal still depend on it; removing the whole handler was only a local diagnostic workaround and trades a menu flash for losing one-handed drawer dismissal.
- **Adopt `chendaohao/dsh-web` commit `fcc45d876` verbatim, including its `buttons.length < 2` check on `projectRow` `rowActions`.** Rejected for that specific guard: on the ungrouped bucket only the new-session `+` button exists, so `buttons.length < 2` prevents tapping `+` from folding the drawer, violating the navigation-folds rule. Testing `button.hasAttribute('data-context-menu-trigger')` on the last button handles `[⋯, +]`, `[+]` and `[⋯]` without that regression.
- **Exempt only `data-context-menu-trigger` inside `sessionRow`.** Rejected because `sessionRow` `rowActions` also renders `sidebar.workspaces.session.row.action` quick-action buttons (pin, archive) whose clicks are stopped from opening the row in `Rows.tsx` and act in place; folding on them would dismiss the drawer on every pin or archive tap.
- **Attach the outside-click listener to `document` so portaled menus are explicitly exempted.** Rejected as unnecessary global surface: body-portaled menus and modals already dispatch outside `frame`, and widening the listener to `document` would add document-wide capture cost and interception risk for non-sidebar surfaces.

## Consequences

On narrow viewports without `data-mobile-nav` and without `data-windows-titlebar`, tapping a session row's `⋯` menu trigger, quick-action buttons, group label or popup surfaces keeps the drawer open; tapping a session row label, a group's new-session `+` (including an ungrouped single-`+` row), a `sidebar-entry` or outside the drawer still folds it.

The rule depends on first-party `ui-workspace` class substrings (`sessionRow`, `projectRow`, `rowActions`, the same convention already pinned in `responsive-contract.spec.ts`) and the `ui-context-menu` / `Menu` contract attributes `data-context-menu-trigger`, `data-menu-popup` and ARIA roles `menu` / `dialog`. Future fixes in this mobile-drawer dismiss family update this note rather than opening a separate per-issue note.

Only `packages/dsh-web-all/src/client/` changed, so profiles linking `@linxin666/dsh-web-all` pick up the rebuilt client bundle on browser page refresh; running `dsh web` hosts do not need a restart for this change.
