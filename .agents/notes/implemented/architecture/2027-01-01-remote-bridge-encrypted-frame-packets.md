# Agent Note: Negotiated encrypted frame packets

Status: implemented

## Problem

The remote bridge already compresses large plaintext frames with `frame.deflate.v1`, but current paired clients use AEAD and that path encrypts the JSON directly. Encrypted bytes are incompressible, so a large response stays a single multi-megabyte ordered frame. A field log showed a roughly 6.96 million-character frame arriving after 21 seconds while a W1 receipt waited behind it for more than 15 seconds and the client rebuilt the session. Per-frame waiting can no longer close the session, but the traffic cost and head-of-line blocking remain.

## Decision

Add the optional host-to-client `frame.packet.v1` capability. A client declares it in `hello.cap`; the host echoes it only to that client and starts packetizing only after the hello answer is written. The protocol minor and every method/event shape stay unchanged.

When a JSON frame exceeds 64 KiB characters, or a per-frame raw-DEFLATE plus base64url form is materially smaller, the host emits `pkt` wrappers. Each wrapper is an ordinary independently encrypted and authenticated W1/text frame with an encoding, message id, index, total count and one bounded piece. Reassembly happens after decryption and before the existing envelope decoder. The sender preserves application order and yields one packet per event-loop turn, allowing lower-layer W1 receipts and probes to interleave. Per-message compression has no shared dictionary.

The receiver keeps at most eight messages, 256 pieces, and bounded retained/decompressed bytes. Invalid indices, malformed base64url, bomb-sized expansion, nesting, and a payload above the existing 10 MiB JSON ceiling are rejected. Old clients do not declare the capability and keep the byte-identical legacy path.

## Testing

`tests/frame-packet.spec.ts` covers compressed round trips, non-BMP Unicode splitting, bounded packet sizes, malformed/out-of-order input, decompression expansion limits, capability advertisement to a declaring client only, and a real connection emitting a large event through the queued packet path. `tests/bond.spec.ts` keeps the delayed-receipt regression. Package typecheck and the targeted files pass. Android has the corresponding assembler and tests; iOS has source and tests but no Xcode toolchain in this Windows session.

## Alternatives considered

Compressing ciphertext or enabling WebSocket permessage-deflate cannot reduce encrypted traffic and the carrier has no extension API. Raising the W1 timeout only postpones the head-of-line problem. Reusing `frame.deflate.v1` inside AEAD would make old declaring clients receive frames they cannot decode, so a new capability is required. Sending all pieces synchronously would preserve the same large queue and was rejected in favor of ordered event-loop pacing.

## Consequences

Downlink text traffic normally shrinks and large replies no longer have to finish as one frame. The cost is wrapper overhead, CPU for per-frame DEFLATE, and one-way feature coverage: client-to-host payloads stay on the existing path. The host prints no packet contents and only the client keeps bounded reassembly state. A deployment needs an updated host and an updated client; an old host simply does not echo the capability.
