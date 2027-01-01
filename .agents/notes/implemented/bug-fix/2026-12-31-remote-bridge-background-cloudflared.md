# Agent Note: Background cloudflared processes in the remote bridge

Status: implemented

## Problem

On Windows a console-less host launching a console binary can open a terminal. The [tunnel watchdog](2026-09-25-tunnel-readiness-watchdog.md) makes the interruption recur on each restart. Checking the binary can open another window before the tunnel starts.

## Decision

The bridge owns the two spawn sites and requests `windowsHide` for the version check and every quick or named connector. The connector keeps its output pipes, exposes the actual child to crash recovery and feeds complete lines to the public cloudflared handlers. A named tunnel still announces its fixed URL only after registration.

## Alternatives considered

Changing the watchdog would leave the first launch visible and weaken recovery. The library constructor spawns immediately without accepting process options. Patching an installed dependency or the global spawn function would be fragile and could affect unrelated plugins.

## Consequences

The bridge maintains a small adapter for the handlers instead of a second log parser. Spawn tests cover the probe, both streams, a replacement process and named registration without opening a public tunnel.
