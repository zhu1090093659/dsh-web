# Agent Note: Pairing QR in the native sidebar footer action

Status: implemented

## Problem

Commit `628d51a7c` (2026-12-26) seated the sidebar pairing QR button at the trailing end of the account launcher row (`triggerRow`, the "已登录 DeepSeek" row) via `pair-entry-seat.tsx`, so the operator could open pairing from the row they already use. Commit `00441feb5` (2026-12-30, DSH 0.4.1-alpha.1 adaptation, released in v0.4.44) moved it back to the official `sidebar.footer.action` slot to remove the DOM seat and `:has()` rules. In host 0.4.1-alpha.1 `SidebarRoot` rendered `footerActions` (`sidebar.footer.action`) above `settingsArea` (`sidebar.settings`) in both widths and declared no inline slot inside `triggerRow`, so the icon landed above the usage foot card and the account row, competing with other footer occupants; the owner asked to restore the account-row DOM seat in the 2026-12-31 note. Host 0.4.1-alpha.2 still has no list slot inside `triggerRow`, but the native-adoption follow-up (explicitly authorized) removed the DOM seat again in favor of the native `sidebar.footer.action` slot, accepting footer placement above Settings in exchange for zero DOM/CSS-hash coupling. This note supersedes the account-row placement decision and the placement half of [sidebar pairing trigger alongside settings](2026-12-18-remote-bridge-sidebar-pair-trigger.md); the two-entry coexistence decision stands.

## Decision

`dsh-remote-bridge` registers the sidebar pairing entry natively and does not mount a DOM seat:

- **Native footer slot.** `pair-entry-seat.tsx` calls `ctx.slots.inject('sidebar.footer.action', ...)` and inside it `ctx.slots.register({ name: 'sidebar.footer.action', id: 'remote-bridge', order: 20, locale: 'remote-bridge', inject: () => ({ read, copy }) }, PairEntry)`. The official slot supplies `wide` and `t`; the host's slot lifecycle owns registration and disposal, and the plugin no longer queries or mutates host DOM.
- **Native wide/rail layout.** `PairEntry` keeps its 36px circular button (`border-radius: 50%` with `corner-shape: round`), `data-dsh-plugin="remote-bridge"`, `data-dsh-part="entry"`, and localized "Pair a phone" /「配对手机」label. `.trigger[data-wide='wide']` uses `margin-inline-start: auto` to sit at the trailing edge of the wide `footerActions` row; in the collapsed rail the host centers it in the footer action column. There is no `.seat` wrapper, `createRoot`, `querySelector`, `body-mutations` observer, `:has()` rule, or host class-name selector.
- **Unchanged panel and settings card.** It shares `usePairPanel` and `PairPanel` (`GET /remote-bridge/pair/token`, official headless `Modal`) with `settings.remoteConnection.extensions` (`id: 'remote-bridge-ios'`, `order: 20`), and each entry keeps its own open/token state.

## Alternatives considered

Keeping the account-row DOM seat (the 2026-12-31 state) was rejected for 0.4.1-alpha.2: it required a `.seat` wrapper, host class-name selectors, a MutationObserver re-seat path and `:has()` exceptions, while the official `sidebar.footer.action` slot already covers every lifecycle and width. The trade-off is accepted: the QR icon now sits in the footer action row above the usage foot card and Settings rather than beside the account sign-in button.

Absolute or fixed positioning of a `sidebar.footer.action` registrant over the account row was rejected: it does not participate in flex layout, can cover `ConnectionIndicator` or `DesktopUpdateIndicator` pills, and drifts during sidebar width transitions and skin overrides.

## Consequences

- Operators open the live pairing QR modal from the sidebar footer icon (trailing edge of the action row in wide mode, centered in the rail) or from the labeled button in Settings → Remote Connection.
- After-only visual check on an isolated checkout `dsh@0.4.1-alpha.2` host (fresh scratch `DSH_HOME`, no running service touched): at 1280x873 the pair button box was `x=236..272, y=709.5..745.5` at the right edge of the 264px footer action row, the usage foot card sat at `y=745.5..827`, and Settings at `y=827..867`. Clicking the icon set `aria-expanded="true"` and opened the QR dialog with a non-empty `data-dsh-qr-value`; Escape closed it. In the collapsed rail the icon sat at `x=9.5..45.5, y=777..813` with `data-wide="rail"` above Settings, the usage card was hidden, and `document.documentElement.scrollWidth` stayed 1280 with no horizontal overflow.
- Unit tests cover native slot injection/registration, wide/rail trigger rendering, QR payload isolation, zero legacy DOM seat, and slot disposal.
