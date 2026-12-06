/**
 * Every relay limit in one place, shared by the Worker and Durable Object so
 * windows and retention cannot drift. scripts/market-relay-limits.test.mjs
 * freezes the values.
 */

// Claim and registration share both buckets, sized for a five-minute refresh
// plus restart churn. The IP bucket uses the exact address, never a subnet, so
// rotating IPv6 and CGNAT identities do not pool. Account-budget protection
// lives in relay-control.js; this limit protects D1 write volume.
export const REGISTER_WINDOW_MS = 5 * 60 * 1000
export const REGISTER_MAX_PER_IP = 60
export const REGISTER_MAX_PER_ID = 3
// Three windows of rate-limit history keep the table bounded; older rows are never read.
export const RATE_LIMIT_RETENTION_MS = 3 * REGISTER_WINDOW_MS
/** Rows not seen for this long are dropped by the cron GC. */
export const REGISTRATION_TTL_MS = 90 * 24 * 60 * 60 * 1000

/** How long a downstream request waits for the connector's response head. */
export const HEAD_TIMEOUT_MS = 60_000
/** How long a downstream WebSocket waits for the connector to accept it. */
export const WS_OPEN_TIMEOUT_MS = 15_000
// Bridge-door rate limit, separate from the claim budget: a connector reconnects
// after network drops, while claims follow the slower tunnel-start cadence.
export const BRIDGE_MAX_PER_ID = 6
export const BRIDGE_MAX_PER_IP = 30
/**
 * The frozen per-stream flow-control window, shared verbatim with the connector:
 * a stream pauses once this many bytes are queued for the phone, and resumes
 * once the phone has read its way back down to LOW.
 */
export const BRIDGE_STREAM_HIGH = 1024 * 1024
export const BRIDGE_STREAM_LOW = 256 * 1024
/**
 * A paused stream that makes no drain progress for this long is harvested: the
 * window is not going to reopen, so waiting longer only holds a phone request
 * and its bytes open for nothing.
 */
export const BRIDGE_STREAM_STALL_MS = 60_000
// Extra queue allowed after pause. In-flight frames from a compliant connector
// must land; an old connector that ignores pause is capped, and overflow is
// dropped and counted.
export const BRIDGE_STREAM_PAUSED_CAP = BRIDGE_STREAM_HIGH + BRIDGE_STREAM_LOW
/** The phone socket's two reconnect codes: connector replaced, or stream harvested as stalled. */
export const BRIDGE_CLOSE_REPLACED = 4001
export const BRIDGE_CLOSE_STALLED = 4002
