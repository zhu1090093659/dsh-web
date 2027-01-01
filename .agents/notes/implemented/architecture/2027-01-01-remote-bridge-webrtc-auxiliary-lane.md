# Agent Note: WebRTC DataChannel as an optional remote-bridge W1 lane

Status: implemented

## Problem

Whale phones can use several direct carriers (signed WSS, regions, UDP, TCP, QUIC), yet failed hole punching and switching can still look like a full session reconnect. RustDesk 1.5 demonstrates a useful model: race ICE/DTLS/SCTP beside existing paths and leave the relay in place. The remote bridge needs a signaling surface for that optional carrier without weakening paired AEAD, the single-writer rule, or existing clients' exact wire behavior.

## Decision

The bridge adds the `transport.webrtc.v1` capability and same-named paired method to protocol v1 without bumping its minor. The capability is advertised only when the client declared it, the signed directory is available, and the carrier's local WebRTC config is enabled. `transport.bond.v1` returns `webrtc: true` only for a client that declared the capability, and a WebRTC-only bond is valid. SDP offers and answers travel only inside the already encrypted request/response; offers are bounded to 128 KiB, validated for an application m-line, and answered with the candidates gathered by a five-second deadline (no later trickle; an unresponsive STUN server cannot block the answer). The new `src/host/webrtc.ts` uses `werift@0.29.5` (a pure TypeScript stack) rather than a native Node addon.

A single ordered reliable binary DataChannel labelled `whale-webrtc-v1` is created by the phone and accepted only once by the host. It does not carry new application protocol: each message is a UTF-8 W1 frame, fragmented with one header byte when larger than 60,000 bytes and bounded at 10 MiB. `WebRtcHost` registers a `webrtc` Lane with `createBond` only after the channel opens; RouteBond probes and confirms it by authenticated W1 `p/r`, and only the existing retransmission/receipt rules can make it carry traffic. Invalid framing or a channel close removes only that lane. The primary WebSocket, current writer and other alternates remain untouched; transient ICE `disconnected` gets five seconds, and a lane without a verified probe for 45 seconds is stopped.

`DSH_REMOTE_WEBRTC` defaults on and accepts `on`, `all`, `1`, empty/unset; `off`, `0`, `false`, or unknown non-empty values disable. `DSH_REMOTE_WEBRTC_ICE_SERVERS` accepts 0–12 validated STUN/TURN JSON entries and fails closed on malformed input or a TURN entry without both username and credential. Host ICE server credentials are never logged or sent to clients. The host UDP helper also queries the shared pool with a 200 ms settle window and returns the most frequently observed mapping. Native clients currently use only their existing STUN configuration, so TURN remains a host-side capability in this increment.

## Alternatives considered

- Replace the relay or the UDP punch with WebRTC. ICE still fails behind restrictive NAT/UDP-blocks and has no guaranteed TURN, so existing paths and the relay remain the fallback rather than being torn down first.
- Send raw business frames over DTLS without W1. DTLS proves only a transient transport peer, not the paired device, and it bypasses the single-writer and no-resend-unknown-writes rules carried by W1.
- Put SDP or candidates on public WebSocket or HTTP fields. Only the paired AEAD request path should see addresses and SDP; trickle ICE would add more unauthenticated surface without being needed for a racing optional lane.
- Use a native Node WebRTC addon. `werift` is pure TypeScript and runs on the supported Node versions without a platform binary; its local loopback behavior is covered by the package test.

## Consequences

- Compatible phones can race a WebRTC direct path beside UDP/TCP/QUIC and keep using the relay until an authenticated W1 round trip confirms it. Old clients see no capability, no bond offer extension, and the same capability and method counts apart from the intentional constants.
- Host tests run real werift PeerConnections on loopback and cover offer/answer, channel-open gating, 130 KB/90 KB bidirectional fragmentation, malformed/oversized frame rejection, and closed config gates. The full remote-bridge Vitest suite also passes.
- Android compiles and runs its JVM framing test; iOS files, Swift package dependency and tests are source-only on Windows. Neither mobile native WebRTC constructor has been exercised against the host in this environment. Public STUN/TURN, cross-version browser/native interop, CGNAT/real carrier switching, throughput and iOS framework embedding remain unverified; those are trackable follow-ups, not claims of this change.