# Agent Note: Sidebar footer pairing trigger alongside Remote Connection settings

Status: implemented

## Problem

Commit 7ab72cb0b moved `dsh-remote-bridge` pairing exclusively into the official Settings → Remote Connection extension card and removed its `sidebar.footer.action` button. The repository owner relies on clicking that bottom-right sidebar icon to reach the iPhone pairing QR code in one step and reported the icon missing after refreshing into 0.4.30.

## Decision

`dsh-remote-bridge` registers two client seats that open the same pairing modal:

- `sidebar.footer.action` (`id: 'remote-bridge'`) renders `PairEntry`, a 36px circular icon button with the package's `QrIcon`, `aria-label` and `title` from `entry.label` ("配对 iPhone"), and semantic attributes `data-dsh-plugin="remote-bridge"` / `data-dsh-part="entry"`. On the wide seat `order: 1` plus `margin-inline-start: auto` puts it on the trailing edge; on the collapsed rail it stacks centered in its 36px column with a 44px hit area via `::after`.
- `settings.remoteConnection.extensions` (`id: 'remote-bridge-ios'`, `order: 20`) keeps `RemoteConnectionExtension` and its labeled "Pair an iPhone" button unchanged.

The `sidebar.footer.action` placement in the first bullet was temporarily replaced by the account-row DOM seat, then restored by the 0.4.1-alpha.2 native-adoption follow-up described in [pairing QR in the native sidebar footer action](2026-12-31-remote-bridge-pair-account-row.md) (`order: 20`, wide trailing edge via `margin-inline-start: auto`, rail centered by the native slot); the two-entry coexistence decision still holds.

Both components share `usePairPanel` and `PairPanel` (the official headless `Modal` over `GET /remote-bridge/pair/token`) while keeping separate open/token state per seat, so opening one never pops the other. Only client code and styles change; the loopback-gated token route, protocol v1 wire surface and host half are untouched, and a GUI reload after rebuilding the client bundle picks the trigger up without restarting `dsh web`.

## Alternatives considered

Keeping pairing only in Settings → Remote Connection was rejected by the owner: it costs navigating to Settings and scrolling to the extension card every time an iPhone needs a code, whereas the sidebar footer is visible from every page.

Reviving the retired `dsh-remote-web-ui` handset-icon panel was rejected: that package was retired in favor of official `@deepseek-ai/dsh-client-remote-connection` for browser QR sign-in and `dsh-remote-bridge` for protocol v1 iOS pairing, and restoring it would bring back the retired tunnel/registry stack. Restoring the `dsh-remote-bridge` sidebar trigger also restores the exact glyph (`QrIcon`) and slot placement (`a26ce5455`) that sat on the trailing edge before 0.4.30.

Removing the Settings card so the sidebar is the only entry was also rejected: the labeled button in Settings remains the discoverable, self-describing entry for operators who do not know the icon.

## Consequences

Operators can open the pairing QR modal either with one click on the sidebar footer icon (bottom-right of the action row in wide mode, stacked column in rail mode) or from the labeled button in Settings → Remote Connection. Unit tests cover dual-slot registration, wide/rail rendering, modal QR payload isolation and the trailing-edge/rail CSS rules. Related earlier sidebar-foot layout history for the retired plugin lives in [remote desktop foot row](../architecture/2026-09-23-remote-desktop-foot-row.md).
