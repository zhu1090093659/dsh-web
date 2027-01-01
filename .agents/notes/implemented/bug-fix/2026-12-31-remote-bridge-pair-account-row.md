# Agent Note: Pairing QR on the sidebar account launcher row

Status: implemented

## Problem

Commit `628d51a7c` (2026-12-26) seated the sidebar pairing QR button at the trailing end of the account launcher row (`triggerRow`, the "已登录 DeepSeek" row) via `pair-entry-seat.tsx`, so the operator could open pairing from the row they already use. Commit `00441feb5` (2026-12-30, DSH 0.4.1-alpha.1 adaptation, released in v0.4.44) moved it back to the official `sidebar.footer.action` slot to remove the DOM seat and `:has()` rules. In host 0.4.1-alpha.1 `SidebarRoot` renders `footerActions` (`sidebar.footer.action`) above `settingsArea` (`sidebar.settings`) in both widths and declares no inline slot inside `triggerRow`, so the icon landed above the usage foot card and the account row, competing with other footer occupants and breaking one-click muscle memory. The owner asked to restore the account-row seat. This note partially supersedes the `sidebar.footer.action` placement in [sidebar pairing trigger alongside settings](2026-12-18-remote-bridge-sidebar-pair-trigger.md) and the `dsh-remote-bridge` seat choice in [DSH 0.4.1-alpha.1 adaptation](../process/2026-12-30-dsh-0.4.1-alpha.1-adaptation.md); both notes' surviving decisions remain linked and current.

## Decision

`dsh-remote-bridge` mounts the sidebar pairing entry with `mountPairEntrySeat` (`src/client/pair-entry-seat.tsx`) inside a `ctx.effect` disposer and does not register into `sidebar.footer.action`:

- **Wide account row.** The container (`[data-dsh-remote-bridge-seat]`, `css.seat`, `data-wide="wide"`) is the last child of `triggerRow` (`[class*="settingsArea"] [class*="triggerRow"]` inside `[class*="footArea"]`). Its own CSS gives only the `.seat` box (`width: var(--pair-seat)`, `height: var(--pair-seat)`, `flex: none`, `margin-inline-start: auto` on `[data-wide='wide']`) and uses no `:has()` or host-class selector, satisfying the Blink `:has()` selector hygiene gate. The host launcher's own flex sizing (`flex: 1` with `min-width: 0`) and label ellipsis share the remaining width, so the 36px circular trigger stays at the row's right end without squeezing or overlapping the account text.
- **Collapsed rail fallback.** When `button[data-collapsed]` is `"true"`, `triggerRow` carries a `railRow` class, or `triggerRow` is absent, the container moves to the first child of `footArea` (`data-wide="rail"`), directly above `footerActions` in the host's column flex stack. A collapsed `triggerRow` is 36px wide and already holds the 36px account avatar, so stacking above it avoids horizontal rail overflow even when other plugins occupy `footerActions`.
- **Self-healing and clean disposal.** `place()` re-runs on `subscribeBodyInvalidations` mutations and locale changes; it moves only its own container, never reorders or reparents React-owned shell nodes, is idempotent (a second mount returns a no-op), and its disposer unsubscribes both listeners, unmounts the React root and removes the container.
- **Unchanged panel and settings card.** `PairEntry` keeps its 36px circular button (`border-radius: 50%` with `corner-shape: round`), `data-dsh-plugin="remote-bridge"`, `data-dsh-part="entry"`, and localized "Pair a phone" /「配对手机」label. It shares `usePairPanel` and `PairPanel` (`GET /remote-bridge/pair/token`, official headless `Modal`) with `settings.remoteConnection.extensions` (`id: 'remote-bridge-ios'`, `order: 20`), and each entry keeps its own open/token state.

## Alternatives considered

Registering into official `sidebar.footer.action` (the v0.4.44 state) was rejected by the owner: host 0.4.1-alpha.1 has no slot inside `triggerRow`, so `sidebar.footer.action` always renders in `footerActions` above Settings and cannot reach the account row. Removing the DOM observer does not remove the placement cost.

Keeping the seat inside `triggerRow` in collapsed rail was rejected: `triggerRow.railRow` is 36px wide and already contains the 36px avatar button, so two 36px controls on one flex line would overflow the 35-36px rail horizontally. Moving the seat to the top of the `footArea` column keeps each control on its own centered 36px line.

Absolute or fixed positioning of a `sidebar.footer.action` registrant over the account row was rejected: it would not participate in flex layout, could cover `ConnectionIndicator` or `DesktopUpdateIndicator` pills, and would drift during sidebar width transitions and skin overrides. Pure flex flow with a `.seat`-only CSS box avoids those couplings.

## Consequences

On host 0.4.1-alpha.1 at `http://127.0.0.1:8099` (rebuilt `packages/dsh-remote-bridge` and reloaded a fresh CDP tab, no `dsh web` restart), wide 1280x800 shows the QR button inside `triggerRow` at x=236..272, y=750..786 on the account row (y=746..790), with「已登录 DeepSeek」label `clientWidth = scrollWidth = 111` (not truncated) and a 76.7px text-to-QR gap. Rail mode places it at x=9.5..45.5, y=704..740, centered above the avatar (`railCenterDelta = 0`, 8px vertical gap, no rail overflow), and re-expanding returns it to `triggerRow`. At 390x844 mobile with the drawer open, the QR sits on the account row inside the viewport with `document.documentElement.scrollWidth === 390`.

Clicking the wide QR button through CDP mouse input opened the pairing modal with a live non-empty pairing URL in `data-dsh-qr-value`, never rendered as dialog text, and Escape closed it. Uncaught page exceptions were 0 in desktop and mobile checks; console 404s observed on load came from unrelated disabled routes (`/api/pet/pets`, `/advisor/state`). Unit tests cover wide/rail placement, `railRow` fallback without `data-collapsed`, rebuilt `triggerRow` re-seating, locale switching, idempotent mount/dispose, absence of `sidebar.footer.action` registration, and `:has()`-free seat CSS.
