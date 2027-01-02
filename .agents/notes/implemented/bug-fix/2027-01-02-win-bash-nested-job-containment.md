# Agent Note: win_bash descendant containment in a nested Windows Job

Status: implemented

## Problem

DSH's subprocess provider assigns ordinary child processes to an outer Win32 Job whose limit flags include `JOB_OBJECT_LIMIT_BREAKAWAY_OK` (0x800). The vendored MSYS2 runtime (`msys-2.0.dll`) requests `CREATE_BREAKAWAY_FROM_JOB` whenever it starts a native Windows program, so `rg.exe`, `python.exe`, `powershell.exe`, `git.exe` and similar descendants leave that outer Job at birth. `win_bash`'s termination contract — timeout, abort, idle reclamation, session disposal, plugin unload and background job cancellation — relied on the provider-managed range, so the direct `bash.exe` died while its native descendants kept running as orphans. `waitForExit()` could report the range empty while those processes still consumed CPU and disk.

The foreground shell's startup handshake only printed a bash version, and background jobs wrote their script to stdin immediately, so neither path learned the bash process's Windows pid before user work started.

## Decision

- Every foreground and background `bash.exe` is placed in its own nested Win32 Job created by the plugin with only `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (0x2000). The limit deliberately omits `BREAKAWAY_OK`; on Windows 8+ the immediate nested Job governs a breakaway request, so MSYS2 cannot take native descendants out of either the inner or the outer provider range.
- The startup handshake reports the bash version and the Windows pid in one framed answer. It runs only shell builtins and a read of `/proc/$$/winpid`, so it forks no child before containment. The foreground handshake assigns the pid to the inner Job before the first model command is written. The background path keeps stdin open, performs the same handshake, assigns the pid, and only then writes the requested script and closes stdin.
- The plugin owns the Job handle for the shell's lifetime. Closing it on direct process exit, explicit disposal, failed startup, background cancellation or job settlement terminates any remaining members through `KILL_ON_JOB_CLOSE`. A shell that cannot create or assign its Job fails startup with `job-containment-failed` and the `pwsh` fallback hint instead of running uncontained.
- The background output source hides the handshake frame by mapping registry offsets past the consumed stdout bytes, so the frame never reaches the job log. `koffi` 3.1.1 is the package's runtime dependency for the Win32 calls.

## Alternatives considered

- Waiting for an upstream DSH change that removes `BREAKAWAY_OK` from the shared outer Job was rejected as the only fix: the plugin can enforce the boundary locally, and existing hosts keep the permissive outer Job.
- Replacing Job containment with `taskkill /F /T /PID` was rejected: in an MSYS2 pipeline a native child's parent can be an intermediate shell, and a crashed or exited parent breaks the tree that `taskkill` walks.
- A native launcher executable was rejected: it would add a second binary to the digest-verified payload and require a native build toolchain; a per-shell nested Job over the host's existing koffi binding changes no payload.
- Letting a failed Job assignment fall back to the old uncontained shell was rejected: it would silently restore the orphan leak this fix removes.

## Consequences

- Timeout, abort, idle reclamation, session disposal, plugin unload and background `job_kill` terminate the full bash descendant tree, including native Windows tools; `waitForExit()` and job settlement reflect that tree.
- Starting a shell now requires koffi and the nested-Job Win32 APIs. Failure to create or assign the Job refuses that shell and names `pwsh` as the fallback rather than running with a weaker guarantee.
- Background job startup waits for the containment handshake before the script runs; stdin is a pipe rather than a prewritten batch. Job output does not contain the handshake frame.
- The per-shell Job handle is held by the host process and closes with it; a host crash also closes the inner Job and terminates its members.

## Testing

- `tests/win32-job.spec.ts` covers the limit flags, process access rights, handle closure on success and failure, idempotent close and handshake parsing.
- `tests/shell.spec.ts` runs the real payload: a foreground session disposal and a background cancellation each start a native node child that records its Windows pid, then verify the child is gone and the temp directory reclaimed.
- `tests/shell-idle.spec.ts` and `tests/background.spec.ts` use injected Job factories and framed stdout to cover idle reclamation assignment, background handshake ordering, cancellation, spawn failure and settlement; the package test and typecheck suites cover the remaining real-payload behavior.
