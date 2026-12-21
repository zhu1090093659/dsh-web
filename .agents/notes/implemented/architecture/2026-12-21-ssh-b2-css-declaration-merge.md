# Agent Note: B2 identical-declaration CSS merge verified by computed-style and pixel equality

Status: implemented

## Problem

`remote-projects.module.css` contained 14 groups of rules (in the same media-query context) with byte-equivalent declaration bodies scattered hundreds of lines apart. Merging selector lists reduces CSS source lines without touching behavior, but naive merging is a regression hazard: moving a selector across intervening rules changes cascade order for elements matching both, and this repo already suffered a prior cleanup regression when `.diff_*` rules referenced via `css['diff_' + kind]` were stripped.

## Decision

Eight non-overlapping pairwise merges were selected greedily from ordered pairs within identical media-context + identical-body groups (merging the moved rule's selector into the target rule's selector list on the target's original position and deleting only the moved rule's block, keeping selector preludes joined with `, ` without line-splicing commas inside `:not(...)` and removing emptied `@media` shells). Every accepted step had to pass **zero** `getComputedStyle` string differences across 62,405 DOM elements (exhaustive class-pair combinations plus 500 random nested parents x 25 random children drawn from all 310 CSS classes, with `data-error`/`data-status`/`data-dsh-ssh-remote-projects-host` attributes and specificity-preserving pseudo-class simulation for `:hover`/`:focus`/`:focus-visible`/`:focus-within`) under BOTH media configurations (desktop `hover: hover` + `no-preference` and touch `hover: none` + `reduce`), and a final check with unexpanded real pseudo-class selectors also gave 0 differences. The merged selector set kept is: `.imageSpinner` into `.spinIcon` (reduced motion), hover `.sessionResting` into `.workspaceFolderSlot`, hover `.sessionActions` into `.workspace` hover actions, `.menuItem:hover`/button hover group into `.menuOptionSelected`, `.deviceRowMain:focus-visible` into `.menuOption:focus-visible`, `.menuAnchorHost.menuAnchorHost` into `[data-dsh-ssh-remote-projects-host]`/`.workspaceList`, `.sessionQuickActions .sessionIconBtn` into `.sessionTime` (hover: none), and `.todoRow[data-status='in_progress'] .todoGlyph` into `.diff_hunk`.

Rejected candidates (including merging `.diff_del`/`.diff_meta` colors into unrelated distant rules, G4 first-position move and G11/G13 alternate directions that showed 1-1600 computed-style diffs) were deliberately left as separate rules rather than forced.

## Testing

Three hard verification layers passed: (1) `lightningcss` (`pattern: '[hash]_[local]'`, `minify: true`) `exports` keys (311 keys) and hashed class names are 100% identical before and after, and `diff_add` still appears in built `lib/client.js` (verified via `dsh-ssh` build); (2) `getComputedStyle` across all 83 stylesheet properties on 62,405 elements reported 0 differences for the cumulative merged stylesheet under both media configurations; (3) R6 Before/After screenshots captured via headless Chrome CDP at identical viewports and media features (with `animation: none !important; transition: none !important` in a shared test stylesheet so rotating spinners and transitions do not cause timing jitter; forced `:hover` via `CSS.forcePseudoState` on desktop rows and `focus-visible` on focus targets) were pixel-identical byte-for-byte (SHA-256 equal for all three pairs) and visually reviewed together:

- Desktop light (`1280x860`, `hover: hover`): SHA-256 `fd523a22070f7368791bf29fefd8bb26c423ceea334976efe9980bbd02a30fd2` (43,827 bytes both).
- Desktop dark (`1280x860`, `prefers-color-scheme: dark`, forced focus-visible): SHA-256 `bc6a6b5c57167b63594ec9ceccc273bd2b4cd69fab9510df323c3a63c6aff4e6` (44,390 bytes both).
- Mobile touch reduced motion (`390x844`, `mobile: true`, `hover: none`, `prefers-reduced-motion: reduce`): SHA-256 `59b6490ef2f0174015778bb1958c92e6d5a1329e431f0e461ec9ec56c6a6292b` (14,707 bytes both).

Existing `remote-projects-ui.spec.tsx` (including Batch 1 diff span non-empty distinct class assertions), `remote-session-actions-client.spec.tsx` and `locales-runtime.spec.ts` pass, and headless Chrome processes and temporary profiles were recycled in-session.

## Alternatives considered

Merging all 14 duplicate groups without a computed-style gate (~73 lines savings) was rejected: candidates such as merging `.diff_del`/`deviceRowMetaError` across 2,000 intervening lines produced hundreds of computed-style differences on real Chrome.

Using static property-family non-interference alone to approve merges was too conservative (0 merges approved) because `display` and `background` appear between nearly every pair of rules even when their selectors rarely overlap.

## Consequences

`remote-projects.module.css` shrinks by 43 net lines with zero computed-style and zero pixel difference in the tested scenarios and unchanged CSS-module export mapping. Dynamic lookup classes such as `css['diff_' + kind]` remain backed by single rules with the same local class names. Changes are in the browser bundle and apply after rebuilding the client bundle and refreshing the page (no remote changes). Related dynamic CSS-key protection rule lives in `packages/dsh-ssh/AGENTS.md`.
