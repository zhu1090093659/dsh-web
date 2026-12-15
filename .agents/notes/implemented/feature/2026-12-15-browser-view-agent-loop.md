# Agent Note: Browser view agent-loop fidelity and efficiency

Status: implemented

## Problem

`dsh-browser-view` could display a live Chromium and send basic CDP input, but its snapshot was a flat DOM dump and its refs resolved through CSS selectors again at action time. A re-render could therefore move an old ref onto another element. Clicking also checked only for a non-zero rectangle: disabled, covered and not-yet-rendered targets were tried immediately. Every action returned only a sentence, so a model needed another full snapshot to learn what changed, while console and network observations lacked stacks, headers, bodies and timing. All DSH sessions also shared one browser storage context.

## Decision

- `browser_snapshot` now adds optional semantic fields (description, value, state list and an interactive flag) to visible DOM nodes, returns a monotonic revision, accepts `query`, `max_nodes` and `since_revision`, and can include a computed delta without changing ref numbering. A missing `since_revision` match simply omits the delta.
- Snapshot expressions record their live elements in a per-document `Symbol.for('dsh.browser-view.snapshot.nodes')` registry. A ref is looked up only in that registry; a disconnected element fails with an actionable message instead of falling back to `document.querySelector`. New snapshots and document replacement clear the previous ref map.
- `browser_click`, `browser_type` and `browser_hover` poll the target until it is visible, enabled/editable and not covered at the hit point, with per-call timeout. Retrying stops before input dispatch is sent. `browser_wait` waits for text, selector state or URL; `browser_find` returns matching nodes; `browser_evaluate` returns a bounded value; `browser_hover` is new.
- Click, type, hover, press and scroll return a compact post-action observation with a new revision and a delta against the prior snapshot. The delta is diagnostic evidence, not a claim that the requested business outcome happened.
- `browser_console` records source coordinates and a stack when Chrome supplies a stack trace. `browser_network` exposes a one-based index and `browser_network_request` reads request/response headers, request body, a bounded response body, duration and encoded transfer length; details evicted from the 500-entry ring are removed.
- In default isolated mode `TabManager` creates one CDP browser context per DSH session and creates that session's targets in it. Session listing, explicit cross-session tab access and panel state are scoped when isolation is enabled; a context creation failure is an error, never a silent fallback to a shared context. Real-browser mode remains explicitly host-shared.
- Host tool operations that use a session are queued FIFO to avoid interleaved navigation and input. `browser_wait` acquires its tab then polls outside that queue so a long wait does not block other sessions.

## Alternatives considered

**Adopt Playwright MCP or its locator engine.** Rejected for now: it would add a large dependency and a second connection lifecycle while the existing CDP transport, screencast and real-browser attach are working assets. The actionability rules can be checked against Playwright's documented checks and implemented behind the existing `ActionCdp` seam.

**Keep selector fallback as a retry path.** Rejected: after a re-render the same selector can identify a different element, which is precisely the silent mis-click this change prevents. A ref must fail rather than guess.

**Put every snapshot directly in every action output.** Rejected: the token cost is the old full-snapshot loop again. The action returns counts plus only changed nodes; the model can request a full or filtered snapshot when needed.

## Consequences

Snapshots are larger because nodes can carry state and values, but `query`, `max_nodes` and deltas give the model narrower alternatives. Every mutating action now performs a full in-page snapshot internally for its delta, so its host-side work increases even though tool round trips usually fall. The FIFO protects shared state at the cost of limited cross-session parallelism except for the polling wait path. Session isolation relies on Chrome's `Target.createBrowserContext`; a browser that refuses it fails the first isolated call loudly. Real-browser tabs remain shared and visible to all sessions by design.

## Testing

The package suite has 304 tests across 26 files, including new waits, evaluate, actionability, semantic snapshot, delta, session isolation, console stack and network detail cases. Typecheck, lint, docs, i18n, emoji, test standards and the package build pass. Tests use the fake CDP transport and jsdom; no live Chrome was launched, so the real `Target.createBrowserContext` path and real layout hit-testing still require a GUI smoke run.