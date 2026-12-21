# Agent Note: Task board SSH runner process identity and linear ledger text bound

Status: implemented

## Problem

The `dsh-task-board-ssh` runner script checked liveness and sent cancel signals using only the numeric pid file and `kill -0`. When a finished wrapper pid was reused by another process, `status` reported the old run as running and `cancel` could signal the unrelated process. When the remote host had no external `setsid` binary (for example macOS), the wrapper did not form its own process group; killing by process group or only killing the wrapper either risked hitting the caller's process group or left inner agent descendant processes running as orphans. Separately, `boundText` in `src/core/ledger.ts` allocated `Array.from(text)` over the entire string before slicing to `max`, making a bounded trim O(text length) in both work and allocation on multi-hundred-kilobyte error/summary fields.

## Decision

The runner script writes `pid.start` alongside `pid` when the `__exec` wrapper starts: on Linux it parses `/proc/<pid>/stat` after the last `)` taking field 22 (`starttime`), rejecting zombie states `Z`/`X`, and on non-Linux hosts it falls back to `ps -o lstart= -p <pid>`. A shared `run_alive` helper checks `kill -0` and, when `pid.start` exists and is non-empty, requires the current start signature to match and excludes zombies; legacy run directories without `pid.start` keep the previous `kill -0` behavior. `status` keeps its existing `state=running` / `state=lost` line format (`parseLauncherStatus` unchanged), and `start` re-entry uses the same liveness predicate for idempotence.

`cancel` only signals a negative PGID when the live pid's current PGID equals the pid (verified process-group leader, the `setsid` case) and `run_alive` passes. Otherwise it never signals a negative PGID (which on no-`setsid` hosts would be the caller's group); it enumerates member/descendant PIDs via `/proc` (falling back to `ps`), orders descendants before their parents, re-verifies each PID's start signature with `start_of` before sending TERM and again before KILL on a timeout escalation path, and removes temporary list files.

`boundText` iterates code points with `for (const ch of text)` up to the normalized character limit and concatenates the prefix. Positive limits stop after `max` code points without scanning the remaining string; negative limits compute total code points to mirror `slice(0, max)` negative-index semantics, and `NaN` maps to limit 0.

## Testing

`tests/launcher-process-pbt.spec.ts` runs the real script under `/bin/sh` with a PATH lacking `setsid`, verifies wrapper and multi-level descendants (including SIGTERM-ignoring descendants) exit after cancel while unrelated group members stay alive, tests PID-reuse `lost`/`not-running` behavior without killing an unrelated pid, checks legacy `pid.start`-absent fallback, runId idempotence and tail, and runs `forAll` differential properties (`runs = 400`) comparing `trimSshLedgerPayload` text trimming against `Array.from(text).slice(0, max).join('')` for arbitrary Unicode and `max` values. The full `dsh-task-board-ssh` vitest suite passes and `parseLauncherStatus` contract tests are unchanged.

## Alternatives considered

Killing by negative wrapper PGID unconditionally was rejected: without `setsid` the wrapper shares the invoking shell's process group, which would kill the caller's own group and SSH session.

Requiring a bash-only subreaper or tmux for process-tree cleanup was rejected: the launcher contract restricts remote execution to POSIX `sh` with common userland and no tmux/systemd dependency.

Truncating `boundText` purely by UTF-16 `slice(0, max)` was rejected because it can split surrogate pairs; iterating code points preserves character boundaries while bounding work to `O(min(n, max))` for non-negative `max`.

## Consequences

Run directories gain one runner-managed `pid.start` file next to `pid`; callers parsing `status`/`start`/`cancel` key=value lines see no format change, and old directories without `pid.start` remain compatible. Cancel on hosts without `setsid` now reaps descendant processes instead of stranding agent processes, and ledger trims no longer allocate a full code-point array for large strings. This is a host-side script change: affected remote hosts receive the new runner script on next run without restarting remote machines; local plugin host bundle reload follows normal DSH service restart rules.
