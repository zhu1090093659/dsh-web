# Agent Note: Skill deletion confirms inside the row

Status: implemented

## Problem

The skill center gated deletion with `window.confirm`. Embedded WebViews such as the HarmonyOS ArkWeb used by DSHM may implement that native JavaScript dialog as a silent `false`, so pressing Delete showed no confirmation, sent no request, and reported no error even though the host delete route worked (`#2106`).

## Decision

`SkillRow` owns an inline delete confirmation and never calls `window.confirm`. The first Delete press only opens the row-local confirmation, clears an old row error, disables the row's other mutations, and focuses Cancel as the safe default. Confirm sends the displayed skill name and path through the existing `SkillApi.remove` call under the existing synchronous busy guard; success closes the confirmation and refreshes the list, while failure keeps the confirmation available beside the error so the user can retry or cancel. The confirmation copy lives in the plugin's zh/en dictionaries and the `dsh-i18n` Russian dictionary.

## Testing

`packages/dsh-skill-explorer/tests/panel.spec.tsx` covers the first press (no native dialog, no host request, confirmation visible, Cancel focused), cancellation (no request and the row action restored), and confirmation (one request with the displayed path and no native dialog).

## Alternatives considered

**Keep `window.confirm` and feature-detect embedded WebViews.** Rejected: a host that silently returns `false` is indistinguishable from a user cancelling a working dialog, so detection cannot restore the missing confirmation or feedback.

**Add a package-local modal or an SDK confirmation overlay.** Rejected: the row already owns every input to the destructive request, and inline controls keep the target and consequence together without adding a client dependency or overlay contract for one action.

## Consequences

Skill deletion works in desktop browsers and embedded WebViews through the same two-step interaction. The confirmation is component state, so leaving the panel or refreshing the list discards it; no pending destructive request survives an unmount. Other packages that still use native dialogs are outside this decision.