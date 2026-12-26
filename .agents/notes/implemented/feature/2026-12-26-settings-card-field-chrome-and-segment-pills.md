# Agent Note: Family settings field chrome and segment pills

Status: implemented

## Problem

Every plugin settings card in the family shares `shared/client/settings/PluginSettingsCard.tsx` and `settings-card.module.css`, and the LiangShen card exposed what that shared chrome had accumulated. Four defects made the panel read as a raw form.

First, `.field` was a two-column grid whose hint lived in the left column beside the control (`"head control" / "hint control"`), so the hint was squeezed to a narrow measure and the label column carried a fixed `flex: 1` while the override meta (`已修改` / `恢复默认`) was pushed far right away from the label it described. Second, the override badge was a grey pill (`bg-module-platform`, 11px) that read like a status chip and the reset action was unadorned 12px text. Third, `.segmentGroup` used a low-alpha ink wash track and a `--dsw-alias-bg-overlay` pill that resolved to the same low-contrast fill as the track under the default light theme, so the selected option had almost no raised edge; the track also allowed wrapping, so a four-option set (prediction timing) folded into two rows inside the right-hand 50% column and pushed the hint down with it. Fourth, the model select was capped at 220px with no tooltip on truncation, so `K3.2 Flash (kimi-code/k3.2-flash)` clipped at the chevron with no way to read the route.

## Decision

- **Field hints live behind a label-side HelpHint (superseding the earlier full-width hint row from this note).** Under [HelpHint bubbles replace inline explanation paragraphs](../architecture/2026-12-26-help-hint-bubbles-for-explanations.md), `.field` uses `grid-template-columns: minmax(0, 1fr) auto` with `grid-template-areas: "head control"`, `column-gap: 20px`, `row-gap: 6px`, `padding: 12px 0`. Labels and controls share one centered line and the hint text rides in the label-side `HelpHint`; only a validation error `.invalid` spans row 2.
- **Override meta sits next to the label.** `.head` is a wrapping flex row (`gap: 4px 10px`), `.label` is `flex: 0 1 auto` with weight 500 and 20px line-height, and `.badges` is `flex: none`. The badge loses its grey pill background and renders as 12px secondary text; `.reset` is a 12px secondary text link that underlines on hover. `已修改 恢复默认` now reads as meta attached to the option name rather than a separate chip.
- **Segment controls adopt the official `SegmentedControl` visual language.** `.segmentGroup` takes `background: var(--dsw-alias-interactive-bg-hover, ...)`, radius 10px, padding 3px, `corner-shape: round`, and never wraps. `.segment` is 13px/500 with 20px line-height and transitions color only; the active pill draws `--dsw-alias-bg-layer-1` with `--dsw-elevation-soft`. Under `body[data-ds-dark-theme]` the thumb lifts with `color-mix(in srgb, var(--dsw-alias-label-primary) 20%, var(--dsw-alias-bg-layer-2))` and a hairline ring, because a white layer token equals the track on dark surfaces.
- **Wide segment sets stack under the label.** `shouldStackSegmentOptions` in `PluginSettingsCard.tsx` returns `true` when the option count exceeds 3 or the summed display units exceed 24 (a CJK character counts two units). `BooleanField` and `ChoiceField` add `css.fieldWide`, which switches the row to `"head" "control"`, stretches the control to 100%, makes `.segmentGroup` a full-width `flex` row and lets each `.segment` grow (`flex: 1 1 auto; padding: 3px 10px`). Three short segments (`继承` / `开` / `关`) keep the compact right-column layout; the LiangShen timing set (four choices including `子 Agent 全完成`) becomes one full-width track.
- **Control widths follow the control's job.** Select controls are 248px (was 220px) and both the custom listbox trigger and the LiangShen model selects carry a `title` with the full label so truncated routes stay discoverable. Plain numeric `ValueField`s (the `numeric` prop without a `range`) get `css.inputNumeric` at 140px; slider-backed and text inputs stay at 220px. Under `@container settings-card (max-width: 440px)` the row stacks `head / control`, every control stretches, and segments fill the available width.
- **LiangShen card specifics.** `PredictionModelField` sets `title` on its native select to the current route (or the inherit label when empty), places static `props.hint` in a label-side `HelpHint` and renders a body `<p>` only for catalog status overrides, retry actions or validation errors; the idle-reclaim step field opts into `numeric`.
- **Tests and evidence.** `shared/tests/plugin-settings-card.spec.tsx` asserts wide-vs-short segment layout and the `shouldStackSegmentOptions` boundary, numeric input width class selection without touching slider-backed fields, and the select trigger `title`. `packages/dsh-liangshen/tests/settings-card.spec.tsx` asserts the four-option timing row uses `fieldWide`, boolean rows stay compact, and the stored route is exposed as a select `title`. Rendered evidence: desktop 1280x873 light and dark, 620px window, and a 380px card width exercising the 440px container query, captured from the live GUI at `http://127.0.0.1:8099` after a package build.

## Alternatives considered

**Keep the two-column hint but widen the card.** Rejected: the card width is set by the settings modal, and even in the 525px body the hint was the narrowest track; moving the hint under the row recovers its natural line length without changing the modal.

**Keep the grey override pill and only soften its colour.** Rejected: the pill made every overridden row look like it carried a status chip, and all rows in the LiangShen card are overridden, so the pill was pure noise; the pill's slot is the only thing that says which rows differ from deployment defaults, and plain secondary text already carries that.

**Let four-option segments wrap inside the right column.** Rejected: wrapping turns one control into two rows with ragged widths and pushes the row height up; a full-width track places all four options on one line and keeps the pill geometry arithmetic.

**Reuse the official `SegmentedControl` component directly.** Rejected: the shared settings card cannot value-import official UI primitives across the client bundle purity boundary; matching its token choices (track fill, layer-1 thumb, elevation shadow) keeps the visual language aligned while the existing `SegmentGroup` pill measurement stays the family's own implementation.

**Give the model select full width and drop the tooltip.** Rejected: a full-width select would dwarf every neighbouring control; 248px shows the common route without truncation, and a native `title` covers the remainder.

## Consequences

- Every family settings card (LiangShen, agents, task board, team, usage, market, browser view, web settings) shares the new row rhythm, override meta style, segment track and control widths; consumers passing no new props keep rendering the shared chrome.
- In the narrow container query every field stacks label and control (with validation errors spanning full width), and segments stretch to fill the row; external consumers of `card.field` / `card.head` / `card.label` (task-board-team, task-board defaults) need no markup change because the class names are unchanged.
- No settings schema, key, stored value or locale string changes; the shared copies were regenerated through `node scripts/sync-shared.mjs`.
- This note supplements [family settings cards carry an identity mark and one-line copy](2026-10-01-family-settings-cards-identity-marks-and-copy.md), whose icon, nested density and body transition decisions stand unchanged.
- The dark-theme thumb overrides the earlier white-alpha highlight documented in `.segmentGroup`; `body[data-ds-dark-theme]` is the only selector that changes.
