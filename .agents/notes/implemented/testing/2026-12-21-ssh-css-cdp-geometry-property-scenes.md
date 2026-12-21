# Agent Note: CSS CDP viewport geometry property scenes for high-value UI roots

Status: implemented

## Problem

Pure CSS and viewport-layout bug roots (the b class in the SSH audit, including the .diff_* dynamic key color regression from 5e31e973c, 28px session row layout, inline metadata width caps, hover/touch action strip visibility, menu viewport containment and menu internal scroll/hit-testing, primary button fill token safety, and narrow sidebar overflow) cannot be verified with jsdom or Node forAll because jsdom has no layout geometry. At the same time, browser geometry tests must not touch the running dsh web service on 127.0.0.1:8099 or depend on a user display.

## Decision

Add a self-contained deterministic script benchmarks/ssh/css-geometry-properties.mjs (also exposed as pnpm bench:ssh:css-geometry) covering 8 named geometry scenes with seeded createPrng inputs (default 48 randomized cases per scene = 384 runs). It compiles the real remote-projects.module.css with lightningcss using the production [hash]_[local] pattern and passes the resulting classMap into the page so dynamic lookups use the exact css['diff_' + kind] expression. For Scene 2 it extracts computeSidebarMenuFrame from DeviceSelector.tsx via the TypeScript AST and transpiles that function at ES2018 (stripping export for inline classic script) so the page runs the real SUT.

Each run spawns its own headless Chrome (/usr/bin/google-chrome --headless=new --no-sandbox --disable-gpu --remote-debugging-port=0) in a detached process group with an isolated temporary user-data-dir under os.tmpdir(), loads a temporary file:// HTML fixture (avoiding HTTP proxy interference with local navigation), measures real getBoundingClientRect / getComputedStyle / elementFromPoint / contrast ratios over CDP, and in finally kills the Chrome process group, removes the profile and fixture file.

Hover media conditions: headless Chrome in this environment reports matchMedia('(hover: hover)') as false and CDP Emulation.setEmulatedMedia features do not override hover. For Scenes 5 and 8 only, the test stylesheet deterministically activates one media branch by mapping @media (hover: hover) to @media all and @media (hover: none) to @media not all (or the inverse) while leaving every rule body unchanged, and uses real CDP CSS.forcePseudoState for :hover on fixed node ids so pseudo-class specificity and matching stay genuine. Scene 5 asserts blockified computed display on flex items (inline-flex computes to flex on flex items, so visibility is checked via non-none display and nonzero width while hidden state checks exact none).

## Testing

Latest clean local run (pnpm bench:ssh:css-geometry): all 8 scenes PASS, 384 total runs, 535-653 ms measured page-side elapsed (RESULT_JSON ok:true), oxlint exit 0 on the script. Per-scene measured invariants:

- Scene 1 diff dynamic keys and color separation (48 runs): all 5 diff_* map keys present and 5 distinct classes; computed colors add rgb(22, 163, 74), del rgb(239, 68, 68), hunk rgb(59, 130, 246), meta rgb(136, 136, 136), ctx rgb(0, 0, 0) pairwise non-colliding as asserted.
- Scene 2 menu frame containment (48 runs): min right margin to viewport 30px; max left/width deviation from CSS variable formula 0px.
- Scene 3 28px session row single line (48 runs): row height range [28, 28], max title height 20px, max right overflow 0px.
- Scene 4 meta width caps (48 runs): max remote meta ratio 0.3734 (cap 0.40), max local meta ratio 0.3584 (cap 0.38), all position static and single line.
- Scene 5 hover vs touch visibility (48 runs across both modes, forcing hover via CSS.forcePseudoState): non-hover desktop actions display none, forced-hover actions visible and non-overlapping title rect with resting hidden; touch actions visible with width > 0 and sessionTime none.
- Scene 6 primary button token and contrast (48 runs, sentinel --dsw-alias-brand-primary #111111): fill resolves button fill token not brand-primary, minimum contrast ratio 6.22 (threshold >= 4.5).
- Scene 7 menuPortal scroll and hit target (48 runs): max portal height 440px within cap, long menus scroll internally and last item after scrolling to bottom is fully inside portal and elementFromPoint hits it.
- Scene 8 narrow sidebar overflow (48 runs, forced hover action strip on 140-240px containers): max row excess over container 0px.

An evidence screenshot of rows, diff spans and primary buttons was reviewed with read_image before deleting the temporary PNG. Supersession check found related menu geometry coverage in ../bug-fix/2026-12-19-ssh-sidebar-device-menu-ux.md (cross-linked, partially overlapping menu geometry, not fully superseded) and kernel discipline in ./2026-12-21-pbt-kernel-shrink-and-async-guards.md.

## Alternatives considered

Running these scenes inside default vitest was rejected so machines or CI runners without Chrome never fail pnpm test; the script is invoked explicitly via pnpm bench:ssh:css-geometry.

Starting a separate dsh web instance on a temporary DSH_HOME was unnecessary for pure CSS layout geometry on plugin classes and would add host boot cost without testing different layout rules.

## Consequences

High-value pure CSS geometry regressions (missing diff_* classes, broken 28px row height, meta exceeding 38%/40%, hover/touch visibility mixups, menu escaping viewport or footer items unreachable, brand-primary button fill, narrow sidebar row overflow) now have an executable, fast, self-cleaning CDP geometry gate. It requires local /usr/bin/google-chrome and lightningcss/typescript devDependencies. Related: [2026-12-19-ssh-sidebar-device-menu-ux](../bug-fix/2026-12-19-ssh-sidebar-device-menu-ux.md).
