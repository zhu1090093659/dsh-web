# Agent Note: win_bash idle shell reclamation

Status: implemented

## Problem

A successful `win_bash` command leaves its persistent bash alive so later calls retain the working directory, environment, functions and history. The owning DSH Agent also remains live after a turn becomes idle so the user can resume the conversation. Consequently `agent/disposed` is not an ordinary turn-completion signal, and a shell used by a long-retained session previously had no bounded idle lifetime.

Each retained local shell also owns a Windows subprocess runner. That runner checks the direct process and Job state every 10 ms until the managed range becomes empty, so unused sessions retained both processes and recurring native queries.

## Decision

- The plugin exposes `idleTimeoutMs`, defaulting to 600000 ms. Zero disables idle reclamation; nonzero accepted values range from 1000 through 86400000 ms. Production passes the resolved value into `ShellRegistry`.
- Every foreground call cancels the owner's prior idle timer before entering the serial queue. Only settlement of the last running or queued call arms a new timer. A callback must still own the exact registered timer record and observe the same live shell with no running command before it reclaims anything.
- Idle expiry disposes the managed process range, including descendants started by that shell. A weak, one-shot restart notice records the state loss without retaining an Agent that never calls the tool again.
- The next result appends that notice to `stderr`; if replacement startup fails, the same notice is appended to the thrown error instead. The notice is consumed once in either case. Existing session-disposal, timeout, abort, shell-exit, sandbox-downgrade and plugin-unload paths remain intact.
- Timers are unreferenced so an idle timeout alone cannot keep the host process alive. Explicit disposal and whole-registry disposal clear their timers.

## Alternatives considered

- Disposing the shell whenever an Agent turn becomes idle was rejected because ordinary turns can contain several separate tool calls, and users expect directory and environment state to survive between those calls.
- Waiting only for `agent/disposed` was rejected because that event correctly follows explicit Agent destruction rather than conversation completion; it cannot bound the process count of retained sessions.
- Changing only the shared runner's polling interval was rejected as the primary fix. The runner belongs to the DSH subprocess provider, and slower polling would still leave one bash/runner pair per used session indefinitely.
- A global registry scan was rejected in favor of one unreferenced timer per live idle shell. Record identity and the running-count guard provide direct expiry without a periodic scan or stale-callback race.

## Consequences

- Ten minutes without a foreground call reclaims the default local persistent shell. A later call transparently creates a replacement but visibly reports that the old current directory, exported variables, functions and history are gone.
- Reclamation terminates descendants in the shell's managed range, including work started with shell `&`. Commands registered through `run_in_background` own separate processes and are not idle-reaped with the foreground shell.
- Operators that require indefinite shell state can set `idleTimeoutMs: 0`; per-call timeout and all explicit disposal paths still apply.
- Remote execution hosts keep their one-shot `bash -c` behavior and do not allocate this local registry entry.

## Testing

- `packages/dsh-win-bash/tests/shell-idle.spec.ts` uses deterministic fake timers and a framed in-memory subprocess to cover the exact expiry boundary, interval renewal, busy-command protection, disabled reclamation, explicit cleanup, the next-result notice and the replacement-handshake error notice.
- `packages/dsh-win-bash/tests/config.spec.ts` covers the default, zero opt-out, lower bound and inclusive upper bound.
- The package test and typecheck commands cover the existing real-payload persistence and disposal suites alongside the new cases; the README and note triplets are checked by the documentation gate.
