# Agent Note: Remote host turn bridge and composer queue/steer

Status: implemented

## Problem

Remote turns started a fresh `dsh --profile headless --json` process on the SSH host. While that turn streamed, the remote composer locked its textarea behind the streaming state, so the operator could not type, queue a follow-up, or steer the running turn. Because the turn ran outside the owning DSH host process, opening that host's own UI on the remote machine showed the session as stopped while the local remote view still showed it running.

## Decision

The host half of `dsh-ssh` starts a mode-0600 Unix socket at `$DSH_HOME/dsh-ssh-host-turn.sock` on POSIX systems. It accepts NDJSON `prompt`, `cancel`, and `update-queue` requests and dispatches them into the owning DSH host's `sessionController`, so prompts, queueing, steering, cancellation, and permission/model selection execute in the process that owns the session. The server subscribes to `session/event` and projects assistant deltas, tool lifecycle, and `turn/end` completion back over the same connection. The remote index probe reports `hostTurnAvailable`; the Mac Host prefers the socket bridge for a normal turn when the device snapshot advertises it and falls back to the `sdk-preset` turn runtime if the socket is unavailable ([Remote preset turn fallback](../bug-fix/2026-12-19-remote-preset-turn-fallback.md)). Steering requires the host bridge; busy-session cancellation uses the host bridge when available and explicit detached-run cancellation on the `sdk-preset` fallback ([detached remote turn lifecycle decoupling](../bug-fix/2026-12-19-ssh-remote-turn-transport-decoupling.md)).

The remote composer keeps the textarea editable while a turn is running. Plain Enter and the primary button queue the draft locally; Cmd/Ctrl+Enter sends it as an immediate steer request through the host bridge. A queue dock lists pending prompts with send-now and remove actions, and queued prompts auto-dispatch after the active turn and any queued follow-up settle. New sessions created through the bridge attach to the matching workspace when `workspaceRegistry` exposes its path.

## Alternatives considered

Keeping only headless turns and merely unlocking the textarea would still lose native steering, and the owning DSH host would continue to treat the external turn as an interrupted or stopped session.

Connecting to the remote DSH web HTTP/WebSocket endpoint over SSH would require discovering the process launch token and a running web host, which desktop and differently configured hosts do not reliably provide.

Writing a long-lived custom headless runner over internal Agent APIs would still be a second process outside the owning host, so its GUI state would stay inconsistent while duplicating upstream agent-loop behavior.

Rendering only the remote host's native queue would leave no optimistic queued echo or fallback when the host is not running; a local FIFO keeps one composer behavior across both transports and still sends each turn to the owning host when available.

## Consequences

The host bridge exists only as a local-user Unix socket with mode 0600 and binds no network port; Windows hosts skip it and use the `sdk-preset` fallback. Remote hosts still running an older plugin version advertise no bridge and fall back to the `sdk-preset` turn runtime. Turning off the plugin or unloading the plugin closes and removes the socket. Unit suites cover the socket server protocol, probe capability, manager bridge selection and `sdk-preset` fallback selection, and composer queueing, steering, and automatic dispatch.
