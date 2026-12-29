# Agent Note: Optional-AEAD `tokenHash` `rid` identity binding on direct and LAN reconnect

Status: implemented

## Problem

After `dsh-web` restarts, an enrolled iOS device reconnecting with the documented AEAD secret `secret = tokenHash(deviceToken)` and `rid = aeadRoutingId(secret)` could still come up `unpaired` whenever its WebSocket upgrade was classified as `direct` or `lan` instead of `tunnel` or `relay-bridge`. `makeUpgradeHandler` (`packages/dsh-remote-bridge/src/index.ts`) only passed `resolveAeadAuth` to `serveUpgrade` on untrusted public ingress. On `direct`/`lan` it attached immediately with `presentedTokenOf(req)` (`Authorization: Bearer` or `?token=`), so an AEAD client that dialed a clean `/ios/v1` path without query or header tokens attached with `auth` undefined. `hello` answered `auth: "unpaired"`, subsequent methods were refused `unpaired`, and the phone treated the persisted credential as invalid and demanded a fresh pairing scan — while `devices.json` on disk still held the device's `tokenHash` row.

Two concrete paths hit that gap: (1) an ingress-classification mismatch between what the phone considers a public AEAD origin (based on URL hostname) and what edge markers classify as `direct`/`lan` (for example, a URL hostname reaching the loopback webServer directly or a LAN forwarder origin outside private-IP literal lists); and (2) any client following the documented `tokenHash` `rid` reconnect rule on loopback or LAN instead of sending `Bearer`/`?token=`.

## Decision

`direct` and `lan` keep optional AEAD, `Authorization: Bearer` and `?token=` compatibility, and no mandatory AEAD, while `makeUpgradeHandler` now passes `resolveAeadAuth` (built on `createAeadSecretLookup`) on those origins too, and `serveUpgrade` (`packages/dsh-remote-bridge/src/host/websocket.ts`) handles `resolveAeadAuth` according to `aead.required`:

1. **Mandatory public ingress (`aead.required: true`, origins `tunnel` and `relay-bridge`) is unchanged.** `hub.attach` is deferred until `ci` confirmation, `resolveAeadAuth` supplies `{ deviceId }` from the `rid`-resolved roster `tokenHash` (never from `Authorization` or query), and an unconfirmed carrier is closed with `1008` at `AEAD_HANDSHAKE_TIMEOUT_MS` (10 s, overridable by `aeadHandshakeTimeoutMs`) without attaching. Public `?token=` upgrades are still refused with HTTP `403` before `serveUpgrade`.
2. **Optional ingress (`aead.required: false`) attaches once by whichever transport is used first.** If the client sends `aead.hi`, the connection attaches on `ci` confirmation with `resolveAeadAuth() ?? handoff.auth`: a `tokenHash` `rid` bound to the key-confirmed AEAD session yields the enrolled `deviceId`, and a bootstrap-token `rid` (no roster row) falls back to the upgrade's Bearer/query identity. If a plaintext protocol frame arrives before AEAD ready, `carrier.onMessage` attaches immediately with `handoff.auth` (query/bearer identity or unpaired), so plaintext `hello`, `pair.begin`/`pair.finish` and `?token=` clients never wait for or get timed out by an AEAD deadline. No 10 s AEAD timer is armed on `direct`/`lan` optional carriers, and an `attach` guard plus a single `carrier.onMessage` listener guarantee at most one `hub.attach` even when `aead.confirm` and sealed `hello` frames arrive in one TCP chunk.
3. **Bootstrap tokens and nonces stay process-memory only.** `PairingService` and its one-shot 30 s tokens and nonces are unchanged: restarting `dsh-web` still invalidates pending pairing codes by design. Only already-issued device credentials (`tokenHash` rows in `remote-bridge/devices.json`) persist across restarts, and now resolve consistently across every ingress classification.

## Testing

`packages/dsh-remote-bridge/tests/aead-reconnect-restart.spec.ts` drives the mounted plugin over real loopback TCP, a real `LanForwarder` and the real ingress gate against a temporary `DSH_HOME`. It pairs a device on process 1, closes and re-mounts the plugin on the same `DSH_HOME` as process 2, and asserts `hello` `auth: "paired"` and `session.list` success on `direct`, `lan` and public gateway reconnects using `tokenHash(deviceToken)` with clean URLs. It also pins that after restart `?token=` and Bearer `deviceToken` still pair, bootstrap-secret AEAD falls back to upgrade Bearer auth, unpaired plaintext gets `unpaired` refusals without socket close, bootstrap pairing works inside optional AEAD on LAN, confirm-plus-sealed-hello single-chunk delivery attaches exactly once for the roster `deviceId`, and an unknown public `rid` fails with `1008` and zero inner replies despite a valid Bearer header.

## Alternatives considered

**Persist `PairingService` bootstrap tokens to disk.** Rejected: one-shot bootstrap tokens are deliberately memory-only so a host restart revokes unscanned pairing codes, and an enrolled phone already holds `deviceToken`. Persisting bootstrap secrets would widen exposure without addressing `unpaired` reconnects.

**Relax public ingress to accept `?token=` or `Authorization` again.** Rejected: that would undo the owning security decision in [relay AEAD security](../architecture/2026-12-26-remote-bridge-relay-aead-push-approval-security.md) and expose device tokens to TLS-terminating relays. Public ingress rules stay intact.

**Force AEAD on `direct`/`lan` or defer all `direct`/`lan` attaches with the 10 s timer.** Rejected: it would break plaintext loopback and LAN clients, `?token=` share-sheet links and `pair.begin` over plaintext. Choosing attach timing by first transport (`aead.hi` vs first plaintext frame) keeps plaintext immediate and AEAD key-confirmed.

## Consequences

- An enrolled phone reconnecting with `tokenHash(deviceToken)` AEAD `rid` now gets `auth: "paired"` after `dsh-web` restarts on `direct`, `lan` and public ingress alike, without query tokens or `Authorization` headers.
- Header/query `deviceToken` auth continues to work unchanged on `direct`/`lan` plaintext connections; on `direct`/`lan` AEAD connections, a roster `tokenHash` `rid` is authoritative when matched and otherwise falls back to `handoff.auth`.
- Running `dsh web` instances must be restarted by the user to load the rebuilt host bundle (`lib/`); this change does not restart any running service.
- Related notes: [dsh-remote-bridge relay AEAD security](../architecture/2026-12-26-remote-bridge-relay-aead-push-approval-security.md).
