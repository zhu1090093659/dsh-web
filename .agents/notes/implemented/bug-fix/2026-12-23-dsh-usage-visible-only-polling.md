# Agent Note: dsh-usage visible-only overview polling

Status: implemented

Partially supersedes the cadence facts in [the usage statistics plugin note](../feature/2026-08-29-usage-statistics-plugin.md), [the sidebar foot card note](../feature/2026-09-23-usage-sidebar-foot-card.md), [the per-day picker note](../feature/2026-10-03-usage-per-day-usage-picker.md), [the pet-decoupling note](../simplification/2026-09-17-usage-pet-decoupling-collapsed-summary.md), and [the sidebar-surface removal note](../simplification/2026-09-18-usage-sidebar-surface-removed.md).

## Problem

The dsh-usage settings section and sidebar foot card refreshed the overview every 10 s and 30 s respectively while the document was visible, including when a mounted card was offscreen, hidden behind CSS, or sitting in the collapsed rail. Every tick entered the host overview route, which resolves provider routes and reads profile namespaces, so an idle UI produced steady RPC and host CPU work even though the host already probes providers on its own cycle (#2153).

The existing polling effects listened only for `visibilitychange`. They could not detect a mounted element that did not intersect the viewport, and both cards called the same overview endpoint independently, so an initial mount or a reveal could send duplicate identical GETs. A timer alone also made every brief reveal another RPC.

## Decision

- The visible defaults are `SECTION_POLL_MS = 60_000` in `UsageSectionCard.tsx` and `FOOT_CARD_POLL_MS = 300_000` in `UsageFootCard.tsx`. Both constants are exported. The existing `pollIntervalSec` setting remains the host provider-probe cycle; no new configuration field is introduced, and the explicit refresh button still sends its POST immediately.
- The shared `useVisiblePolling` hook in `src/client/visible-polling.ts` returns a callback ref attached to each card's root element. It polls only while `enabled` is true, `document.visibilityState` is `visible`, and the observed element intersects the viewport (`IntersectionObserver` with threshold 0). It clears its timer and disconnects on disable, document hide, element exit, or unmount. Without `IntersectionObserver` it falls back to the document-visibility gate.
- The hook records the last scheduled poll in a ref that survives effect re-runs. The first active period polls immediately; returning to view polls immediately only when at least one interval has elapsed, otherwise it schedules the remaining time. Each tick schedules the next interval after polling. This keeps the cadence during continuous visibility, catches up after a long hide, avoids extra RPCs from quick scroll or tab toggles, and prevents React StrictMode's effect replay from sending a duplicate first read.
- `singleFlight` wraps only the client overview GET. Concurrent calls receive the same promise, and the in-flight slot clears on both fulfilment and rejection; a settled response is never cached. The explicit POST refresh stays outside this wrapper, so a forced provider refresh can never reuse an older GET.

## Alternatives considered

- Adding separate configurable intervals for both cards was rejected for this fix: raised defaults satisfy the issue without adding schema, settings UI, translations, and migration surface for two display cadences. The existing `pollIntervalSec` continues to describe host probes only.
- Lowering only the timer frequencies was rejected because mounted-but-hidden cards and the collapsed rail would still poll forever. The element observation is what makes the cost follow actual visibility.
- Increasing the host settings-descriptor TTL or caching complete overview responses was rejected as the primary fix: neither removes the unnecessary RPCs, and caching a completed answer would show stale usage or miss a settings/currency change. The existing descriptor snapshot remains bounded and invalidated by settings updates.
- Resetting a full interval on every reveal, or polling unconditionally on each reveal, was rejected. The former can delay the sidebar by almost five minutes after a long hidden period; the latter turns quick scroll or tab switches into extra RPCs. Remaining-time scheduling covers both cases.

## Consequences

- A continuously visible settings section refreshes once per minute and a continuously visible foot card once per five minutes, down from ten and two scheduled reads per minute respectively. A quick hide and reveal adds no read; a reveal after an elapsed interval performs one catch-up read. Hidden, disabled, unmounted, and offscreen cards perform no scheduled reads.
- The foot card can show data up to five minutes old while continuously visible; the settings refresh button still calls the host refresh immediately, and returning to a stale card catches up. Coalescing only overlaps identical GETs, so non-overlapping section and foot ticks still make separate requests.
- The browser half and its tests own this behavior. Existing notes that named 10 s or 30 s cadences now point here for the current contract, while their other decisions stand.
- Browsers without `IntersectionObserver` lose element-level gating and keep the document-visibility pause. The host service, its route contract, persisted state, and the `pollIntervalSec` meaning are unchanged.

## Testing

- `packages/dsh-usage/tests/visible-polling.spec.tsx` covers simultaneous request sharing, release after success and failure, immediate first polling, periodic cadence, initial offscreen suppression, viewport exit and re-entry, remaining-time resume after a brief hide, catch-up after a stale hide, initially hidden documents, disable and unmount cleanup, and StrictMode effect replay.
- `packages/dsh-usage/tests/section-card.spec.tsx` and `packages/dsh-usage/tests/foot-card.spec.tsx` pin each default constant and advance fake time through one real component schedule to assert the emitted poll timestamps.
- `pnpm --filter @linxin666/dsh-usage test` and package typechecking run the new coverage with the existing host, route, ledger, and UI suites; the README triplet is checked by the repository docs gate.
