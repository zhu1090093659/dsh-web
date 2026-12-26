# Agent Note: Browser view agent-loop fidelity and efficiency

Status: implemented

## Problem

`dsh-browser-view` could display a live Chromium and send basic CDP input, but its snapshot was a flat DOM dump and its refs resolved through CSS selectors again at action time. A re-render could therefore move an old ref onto another element. Clicking also checked only for a non-zero rectangle: disabled, covered and not-yet-rendered targets were tried immediately. Every action returned only a sentence, so a model needed another full snapshot to learn what changed, while console and network observations lacked stacks, headers, bodies and timing. All DSH sessions also shared one browser storage context.

## Decision

- `browser_snapshot` now adds optional semantic fields (description, value, state list and an interactive flag) to visible DOM nodes, returns a monotonic revision, accepts `query`, `max_nodes` and `since_revision`, and can include a computed delta without changing ref numbering. A missing `since_revision` match simply omits the delta.
- Snapshot expressions record their live elements in a per-document `Symbol.for('dsh.browser-view.snapshot.nodes')` registry. A ref is looked up only in that registry; a disconnected element fails with an actionable message instead of falling back to `document.querySelector`. New snapshots and document replacement clear the previous ref map.
- `browser_click`, `browser_type` and `browser_hover` poll the target until it is visible, enabled/editable and not covered at the hit point, with per-call timeout. Retrying stops before input dispatch is sent. `browser_wait` waits for text, selector state or URL; `browser_find` returns matching nodes; `browser_evaluate` returns a bounded value (writing truncated full text to an `overflowPath` spill file when `evaluatePage` receives an `onOverflow` sink; `browser_snapshot` similarly writes full JSON to `overflowPath` when cut by its inline character budget); `browser_hover` is new.
- `CdpClient.handleMessage` unwraps the CDP frame's outer `result` before resolving `CdpTransport.send`, so every `Runtime.evaluate` caller receives `{ result: RemoteObject, exceptionDetails? }` directly. `evaluatePage` (backing `browser_evaluate`) reads the `RemoteObject` at `response.result` and page errors at `response.exceptionDetails`, never `response.result.result`.
- Click, type, hover, press and scroll return a compact post-action observation with a new revision and a delta against the prior snapshot. The delta is diagnostic evidence, not a claim that the requested business outcome happened.
- `browser_console` records source coordinates and a stack when Chrome supplies a stack trace. `browser_network` exposes a one-based index and `browser_network_request` reads request/response headers, request body, a bounded response body, duration and encoded transfer length; details evicted from the 500-entry ring are removed.
- In default isolated mode `TabManager` creates one CDP browser context per DSH session and creates that session's targets in it. Session listing, explicit cross-session tab access and panel state are scoped when isolation is enabled; a context creation failure is an error, never a silent fallback to a shared context. Real-browser mode remains explicitly host-shared.
- Host tool operations that use a session are queued FIFO to avoid interleaved navigation and input. `browser_wait` acquires its tab then polls outside that queue so a long wait does not block other sessions.

## Alternatives considered

**Adopt Playwright MCP or its locator engine.** Rejected for now: it would add a large dependency and a second connection lifecycle while the existing CDP transport, screencast and real-browser attach are working assets. The actionability rules can be checked against Playwright's documented checks and implemented behind the existing `ActionCdp` seam.

**Keep selector fallback as a retry path.** Rejected: after a re-render the same selector can identify a different element, which is precisely the silent mis-click this change prevents. A ref must fail rather than guess.

**Put every snapshot directly in every action output.** Rejected: the token cost is the old full-snapshot loop again. The action returns counts plus only changed nodes; the model can request a full or filtered snapshot when needed.

**Let `evaluatePage` unwrap `.result` a second time and shape test doubles to match.** Rejected: `CdpTransport.send` already resolves the unwrapped command result, so a second `.result` discards the `RemoteObject` and returns `undefined` for every expression while double-nested mocks stay green.

## Consequences

Snapshots are larger because nodes can carry state and values, but `query`, `max_nodes` and deltas give the model narrower alternatives. Every mutating action now performs a full in-page snapshot internally for its delta, so its host-side work increases even though tool round trips usually fall. The FIFO protects shared state at the cost of limited cross-session parallelism except for the polling wait path. Session isolation relies on Chrome's `Target.createBrowserContext`; a browser that refuses it fails the first isolated call loudly. Real-browser tabs remain shared and visible to all sessions by design.

Overflow files from `OverflowStore` live in a private `0700` temp directory as `0600` files pruned by `toolCallId` group (newest 3) and removed on `dispose`/exit; screenshots still go only through the attachment service. Streaming `frame` fan-out is coalesced per sink with `coalesceLatest` and `bufferedAmount` backpressure. See [tool output overflow pointers and frame coalescing](2026-12-26-tool-output-overflow-and-frame-coalescing.md) for the full spill and coalescing contract.

Because command-result unwrapping belongs to `CdpClient` rather than each tool, any `FakeTransport` response for `Runtime.evaluate` represents the post-unwrap `{ result: RemoteObject, exceptionDetails? }` shape. A test double that adds an extra `result` layer certifies a wire contract the transport never produces.

## Testing

The package suite covers waits, evaluate, actionability, semantic snapshot, delta, session isolation, console stack and network detail cases, and passes typecheck, lint, docs, i18n, emoji, test standards and the package build. Besides `FakeTransport` and jsdom cases, `evaluatePage` runs through a real `CdpClient` over loopback WebSocket against `startFakeCdpEndpoint`, which wraps answers in the CDP envelope `{ id, result: <command result> }`; those contract tests cover number, string and object results, truncation, `exceptionDetails` error descriptions, `sessionId` routing and `awaitPromise` parameters. Unit tests do not launch Chrome, so the real `Target.createBrowserContext` path and real layout hit-testing still require a GUI smoke run.
