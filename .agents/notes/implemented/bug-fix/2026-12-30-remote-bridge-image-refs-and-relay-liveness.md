# Agent Note: Session-bound image references and relay liveness

Status: implemented

## Problem

The phone submits an image ID. The current gateway expects a full image reference and treats the session ID only as a permission scope. Forwarding just the ID failed boundary validation. Separately, the outbound relay socket lacked active liveness detection; nearby log lines do not establish causation.

## Decision

- Keep the phone request unchanged. Resolve the reference from typed image blocks in raw session records before trimming. Keep up to 512 recent references per subscription, share cold history scans with the watermark-based path index, and never cache image bytes. Reject unknown IDs, guard the frame budget and verify the returned ID.
- Bound the relay upgrade to 12 seconds, use TCP keepalive and send WebSocket control pings every 15 seconds. Any inbound data clears the missed count. Drop at the next tick after two misses and use the existing backoff. Scope callbacks and cleanup to the socket that owns the traffic.
- Grow the partial frame buffer geometrically and concatenate continuation payloads once. Keep control frames independent of application traffic.

## Alternatives considered

Trusting a client-supplied reference would bypass the session check. Walking every session page per thumbnail multiplies work. Raising mobile timeouts alone cannot detect a stale outbound relay.

## Consequences

The phone protocol, ingress checks and encryption are unchanged. A cold read still needs a session lookup. Loopback tests exercise control frames, silent peers, reconnect and sliced images; real networks require separate observation after deployment.
