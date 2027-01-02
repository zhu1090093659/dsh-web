# Agent Note: Remove hashed host class-name dependencies across plugin DOM shims

Status: implemented

## Problem

Several plugins still located official host DOM through CSS Module class-name fragments: `dsh-web-all` matched `[class*="sidebarCol"]` / `centerCol` / `detailsCol` / `rightbarCol` to stamp `data-pane` and `data-dsh-frame`, and `[class*="sessionRow"]` / `projectRow` / `rowActions` for mobile drawer dismissal; `dsh-ssh` matched `_sessionRow`, `_projectRow`, `_title`, `_projectText`, `_primary`, `_thumbnail` and `_remove`; `dsh-agents` scanned `span[class*="triggerLabel"]` and `closest('[class*="row"]')` and shipped a stale `span[class*="triggerEffort"]` rule; `dsh-session-id` targeted `[class*='footerActions']`. A host restyle or SDK upgrade that changes hashed class names silently breaks pane stamping, row metadata, hero submit and the mirror label overlay. This complements the account-row pairing seat hardening in [pairing QR on the sidebar account launcher row](2026-12-31-remote-bridge-pair-account-row.md), [mobile drawer dismiss for row actions](2026-12-26-mobile-drawer-row-actions.md), [ssh sidebar device row and local metadata](2026-12-18-ssh-sidebar-device-row-and-local-metadata.md), [agents native model selector](../feature/2026-12-20-agents-native-model-selector.md) and [usage sidebar foot card](../feature/2026-09-23-usage-sidebar-foot-card.md).

## Decision

Every runtime host lookup in these paths uses stable `data-slot`, `data-*`, role or structural hooks, and each package pins the host contract it reads:

- **web-all.** Pane columns come from `[data-slot="sidebar"]`, `[data-slot="main"]` (two levels up to the center column) and `[data-rightbar-col]`; the frame is the sidebar column's parent. Mobile drawer rows come from `[data-row-key^="session:"]` / `[data-row-key^="workspace:"]` and the row's trailing button-bearing child as the action strip. `tests/host-layout-contract.spec.ts` pins the official slot renders, row keys, data-rightbar-col and context-menu marker, and asserts the compat source contains no `class*=`.
- **dsh-ssh.** Local session and workspace metadata anchor on `[data-row-key^="..."][role="treeitem"]`; the session title is matched by the summary `displayTitle` with the second direct child as the rename fallback; the workspace device badge is inserted before the trailing action strip. Hero submit treats the last button in `[data-composer-card]` as the primary control, draft attachment previews as blob/data images inside buttons, and removes attachments through the sibling remove button. `tests/host-seat-contract.spec.ts` pins the official Rows/InputBar/ComposerAttachments structure and asserts the sources no longer match the old class fragments.
- **dsh-agents.** The mirror label overlay finds the host trigger label span through its own `[data-dsh-part="mirror-model-label"]` marker inside `[data-slot="conversation.input.model.label"]`, bounds its width inside `[data-composer-card]`, and tags the host's text-only caption span with `data-dsh-agents-mirror-caption` so the stylesheet hides it without `:has` or class names; this replaces the stale `triggerEffort` rule and empties the CSS selector hygiene baseline. `tests/host-model-label-contract.spec.ts` pins the native label slot, menu trigger and composer card.
- **dsh-session-id.** Rail footer stacking targets `[data-slot="sidebar.footer.action"]:has([data-dsh-plugin='session-id'][data-wide='rail'])` with `display: flex !important` to override the renderer's inline `display: contents`, replacing `[class*='footerActions']`.
- **dsh-usage.** `tests/foot-card-host-contract.spec.ts` pins the `sidebar.settings` slot declaration, its slot wrapper render and the `data-slot` anchor used by `foot-card-mount.tsx`, and asserts the mount source contains no `class*=`.

## Alternatives considered

Keeping the hashed class fragments was rejected: they tie every shim to CSS Module hash output rather than the renderer's `data-slot` contract, so a host restyle or SDK bump moves or disables features with no failing check.

Moving ssh local row metadata into the native `sidebar.session.row.trailing` slot was rejected for this change: the slot renders inside the trailing resting strip, whereas local and remote rows currently keep the metadata inline after the title; the structural anchor keeps the shipped placement.

Hiding the agents effort caption with structural `:has()` selectors was rejected: it keeps a `has-outside-subject` finding (ancestor-chain invalidation cost) in the CSS hygiene baseline. The `data-dsh-agents-mirror-caption` marker removes both the class dependency and the `:has` finding.

## Consequences

- None of these runtime host lookups depends on CSS Module class names anymore; the only remaining `[class*=` in package sources is the accepted hash-agnostic `_infostring` / `_language` fallback in `dsh-diagrams` (its primary path is the native fence slot).
- The host contract tests read the installed official packages' sources; an SDK cohort upgrade that moves a slot, attribute, row order or button order fails `pnpm test` and forces the adapter to be reviewed before release.
- Package tests build fixtures from the stable hooks; `scripts/css-selector-hygiene.test.mjs` has an empty `BASELINE_FINDINGS` and the mobile-drawer note's selector facts were updated to the `data-row-key` form.
