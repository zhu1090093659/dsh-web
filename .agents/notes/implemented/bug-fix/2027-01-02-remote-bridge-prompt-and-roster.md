# Agent Note: Bounded mobile prompt decoding and restored run titles

Status: implemented

## Problem

The desktop exception for a multi-image mobile prompt points at the base64url regexp in the sealed envelope decoder. That synchronous exception can escape the socket callback. Separately, the live title service can return nothing for a restored child whose creation label is still present in the roster projections.

## Decision

Use canonical decode and exact re-encoding for both sealed frames and [packet reassembly](../architecture/2027-01-01-remote-bridge-encrypted-frame-packets.md). Do not run a repeating regexp over the message. Decoder exceptions fail the affected connection with a static policy error; framing limits, authentication and replay handling do not change.

Keep projected and cached session names first. Only for an explicit subagent with a parent, use the descriptor label or the matching parent catalog entry as the roster title when no name is available. Index catalog entries once per roster, never by a bare child ID across parents.

## Alternatives considered

Increasing the stack or changing the frame ceiling does not remove the failing operation. Accepting the permissive decoder alone would admit non-canonical input.

Following every child to discover its title adds subscriptions and traffic when the listing already has the relevant facts.

## Consequences

No method or capability changes. The relay tests exchange a multi-image request followed by a heartbeat on the same session and reject non-canonical encodings. Roster tests distinguish title overrides, cold children, unrelated parents and ordinary forks.
