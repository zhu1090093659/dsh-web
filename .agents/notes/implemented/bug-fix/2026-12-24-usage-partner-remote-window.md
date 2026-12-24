# Agent Note: Server-controlled usage partner campaign window

Status: implemented

## Problem

The original usage partner banner was bundled without any campaign switch or end time even though the sponsorship agreement lasts only one month. An installation that never upgrades would therefore keep displaying the advertisement indefinitely. The replacement must let the operator end a campaign without another plugin release, keep an active campaign continuously visible, and avoid granting the remote service control over creative markup. It must also be explicit that already distributed packages cannot gain a remote reader retroactively.

## Decision

`market/src/usage-partner.json` publishes schema version 1 with `enabled`, `startsAt`, and `endsAt` at the fixed `https://dsh-market.com/usage-partner.json` URL with `Cache-Control: no-store`. The initial ModelGo window is `[2026-12-21T00:00:00+08:00, 2027-01-22T00:00:00+08:00)`, covering the agreed start and end dates in Beijing time. Only the switch and timestamps are remote; the logo, copy, and links remain bundled.

The usage host fetches that fixed URL with a five-second timeout, a 4 KiB body cap, JSON media-type enforcement, and strict timestamp/window validation. It uses its own clock and the half-open interval to answer the self-fenced, uncached `/api/dsh-usage/partner` route with `show` and `remainingMs`. Missing, malformed, disabled, not-yet-started, expired, oversized, and unreachable configurations all produce `show: false`.

The browser starts hidden and reads only the same-origin plugin route. While the document is visible it revalidates every 60 seconds without clearing a still-valid banner, so an active campaign remains continuously visible rather than receiving a short lease. A successful active response schedules hiding at its actual `endsAt`; a disabled or failed response hides immediately. Returning to a visible document hides and revalidates instead of trusting a stale page. The previous [placement and creative note](../feature/2026-12-21-usage-partner-banner.md) remains the owner of the banner composition.

## Alternatives considered

A permanently bundled banner was rejected because it cannot represent a fixed-duration agreement. Direct browser access to the market URL was rejected in favor of the host proxy, which avoids adding CORS and CSP requirements and preserves the existing loopback/paired-connection fence. A short display lease was rejected because it introduces arbitrary expiry during a valid campaign; periodic silent revalidation plus a timer for the contractual end provides the required behavior without that concept. Remote creative or markup was rejected as unnecessary scope and an avoidable content-injection boundary.

## Consequences

Operators can stop supported installations by disabling or editing the market JSON and deploying the market site; an open visible page observes a disable at its next one-minute review. Expiry is enforced locally at the host-computed deadline as well as by subsequent responses. Network or validation failure hides the banner even during the nominal campaign window, deliberately favoring absence over an unbounded stale advertisement. Packages released before this mechanism remain unconditional and must be upgraded; deploying the market JSON alone does not change them, and this repository change does not itself publish a new npm package.

## Testing

Pure and host tests cover the start-inclusive/end-exclusive boundary, disabled and malformed schemas, fixed URL and no-store fetch, media type, size and transport failures. Route tests cover the uncached response. Client tests cover initial hiding, active rendering, tab and plugin switches, continuous visibility across a successful review, actual deadline hiding, and transport-failure hiding.
