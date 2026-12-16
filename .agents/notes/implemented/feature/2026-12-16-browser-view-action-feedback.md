# Agent Note: Browser view action feedback

Status: implemented

## Problem

The live browser panel showed the page and a footer naming the latest tool, but the viewer could not see where an action landed. A click, hover, typed target or scroll appeared only as a JPEG update plus a sentence such as `Clicked ref 2 (button "Pay")`. The action outcome already resolved an exact viewport point and, for element targets, an element box, yet neither reached the panel. Users watching a run had to infer the interaction from the page changing, which is especially weak when the change is small, delayed or visually subtle. The official desktop Computer Use surface solves the analogous problem for native windows with its own border and virtual pointer; the browser panel needs an overlay in its own frame coordinate space rather than those native window overlays. This extends the observation loop recorded in [Browser view agent-loop fidelity and efficiency](2026-12-15-browser-view-agent-loop.md).

## Decision

- An action outcome may carry optional `feedback`: the tab id, one of the `click`, `hover`, `type`, `scroll` or `press` gestures, the page URL captured before dispatch, a viewport pointer point when input used one, and the resolved element box when the target was an element. A coordinate-only click or scroll has a pointer but no box; keyboard-only input has neither.
- The existing action trace broadcasts that feedback on the browser-view socket. It is ephemeral presentation data: the model-facing tool output schemas and results stay unchanged, and no feedback enters the snapshot or console/network evidence.
- The client validates every optional feedback field; malformed feedback is ignored while its text trace is kept. It projects viewport geometry into normalized frame coordinates, clamps the pointer to the frame and clips the target box to its visible intersection. Geometry that cannot be projected draws no false highlight.
- The panel overlays the captured JPEG without modifying the frame or page: a cobalt frame glow for any feedback, an element outline when a target box exists, a virtual pointer that travels from the previous pointer position to the new point, a soft pulse and a click ripple. On the first pointer action it enters from a nearby in-frame offset. With reduced motion enabled all marks appear at their final positions without travel, pulsing or ripple animations.
- Feedback is replaced by the next pointer action on the visible tab and clears after 2.2 seconds, on a URL or tab change, on a browser-source change, and when the panel shows an error. Feedback for another tab is ignored by the visible panel.

## Alternatives considered

**Reuse the official CUA native border and pointer animator.** Rejected: `dsh-cua-animations` listens to native Computer Use window events and draws on the viewer's desktop. This plugin may drive headless Chromium on another machine and its view is a JPEG inside the Web GUI, so a desktop overlay would not align with the panel or be visible to a remote viewer.

**Draw into the page or bake marks into the JPEG frame.** Rejected: page-side marks would alter DOM state, screenshots and hit testing, while baking pixels would contaminate the evidence the agent and user inspect. A pointer-events-none DOM overlay is view-only and leaves captures unchanged.

**Keep the pointer and target visible indefinitely.** Rejected: a later reflow or navigation would turn a persistent highlight into misleading evidence. A short lifetime plus navigation and tab cleanup preserves the moment without leaving stale marks.

**Return feedback to the model as part of the action result.** Rejected: the model already receives a precise summary and observation delta, geometry would add output tokens and schema churn, and the panel can consume it directly over the existing socket.

## Consequences

- The wire protocol stays version 1 because `feedback` is additive and optional. A new host with an older client still shows the text trace, and a new client with an older host simply has no overlay.
- Element probing already evaluated the target rectangle; it now returns the same rectangle as the box, with no extra page round trip. Each eligible trace adds a small socket payload only to panels, not to tool outputs.
- The overlay shows where input was dispatched, not whether the intended outcome succeeded. Because the frame is captured after dispatch, a reflow or single-page update that keeps the URL can briefly leave the outline offset from the new layout; navigation clears it. Keyboard-only input lights the frame but has no pointer or target box.
- The feature is Chromium panel presentation only. It adds no operating-system overlay, controls no real desktop pointer and does not reproduce the official CUA animator's D3D12 or Metal rendering.

## Testing

The package suite covers action geometry on click, scroll, press and coordinate-only click; strict optional-feedback parsing and rejection of malformed values; projection, clipping, invalid frame sizes and pointer travel starts; overlay markup, coordinate alignment, keyboard-only feedback, foreign-tab ignoring, URL-change cleanup and lifetime expiry. Package typecheck, unit tests, lint, docs and build, plus a live GUI verification, are required for delivery.
