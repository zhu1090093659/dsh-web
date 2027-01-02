# @linxin666/dsh-win-bash

English | [中文](README.zh.md)

A pinned, private bash for Windows x64 DSH sessions. The plugin ships its own
Git for Windows MinGit payload, keeps one persistent bash process per session
behind the `win_bash` tool, and never falls back to a bash found on `PATH`.

## Why

Models write shell commands in bash syntax - pipelines, `$VAR`, single
quotes, here-documents - and a Windows session whose only shell is PowerShell
answers many of them with a syntax error. Each error costs a round trip and
teaches the model nothing about the right dialect. This package removes that
loop by giving the session a real MSYS2 bash whose version and bytes are
pinned, so the dialect the model writes is the dialect that runs.

The shell is persistent because shell work is stateful: a command that `cd`s
or exports a variable expects the next command to see it. One process per
session is what makes that true.

## What it does

- Registers ONE model-facing tool, `win_bash`. The name is deliberately not
  `bash`: the host already mounts its own bash-family tools, and sharing a
  name would replace or be replaced, silently either way.
- Keeps one persistent `bash -s` process per calling session. The working
  directory, exported variables, functions, aliases and shell history survive
  across calls for that session and belong to no other session. Idle reclamation
  stops the process; the next call starts fresh and says which state was lost.
- Runs each call as a foreground command with bounded stdout and stderr,
  separated streams, and the command's real exit code. Output past the budget
  is reported as truncated, in the text the model reads, rather than being cut
  silently.
- Renders terminal escapes out of that text. On Windows, colour libraries
  decide on the platform rather than on whether a terminal is attached, so a
  piped `vitest` or `pnpm` run still emits colour codes; the tool carries the
  bytes through and drops them where the text is rendered, so a caller reads
  the message instead of `ESC [ 3 3 m`. A line a progress renderer repainted in
  place shows the frame it finished on. The streams and the spill files keep
  the exact bytes.
- Optionally runs a command as a background job in its own pinned bash process
  and returns a job id at once, so a long build or watch does not hold the call
  open or die with the session's shell. See [Background commands](#background-commands).
- Gives every shell its own private directory under the machine's temp root for
  `TMPDIR`/`TMP`/`TEMP`, and deletes it when that shell ends — on `exit`, on
  timeout, abort or idle expiry, on session disposal, on plugin unload, and when a background
  job settles. Directories a killed host never got to delete are reclaimed on the
  next start, by the pid in their name, so the temp root does not grow one
  directory per shell.
- Puts every foreground and background bash process in its own nested Windows
  Job without breakaway permission, so native descendants such as `rg.exe`,
  `python.exe`, `git.exe` and `powershell.exe` cannot leave the managed range.
  Timeout, abort, idle reclamation, session disposal, plugin unload and
  background cancellation terminate the whole tree; a shell whose Job cannot be
  created refuses to start and names the `pwsh` fallback.
- Supplies every shell with an explicit `HOME`: an existing host value is preserved, otherwise Node's Unicode user-home path is used so a non-ASCII Windows profile does not pass through MSYS's ANSI inference.
- Verifies the vendored payload against its SHA256 manifest and publishes a
  verified copy under the DSH home before the tool is registered at all; a
  mismatch refuses the mount, and every shell runs from that copy rather than
  from the package directory.
- Replaces the host's own `pwsh` tool on the session's model-facing surface
  while `win_bash` is registered, so command work goes to bash instead of to
  the shell a model already knows. See [Which shell to use](#which-shell-to-use).

It adds no settings section and no HTTP route: the Host renders this row's
configuration form from the plugin's own Config schema. Its browser half is
presentation-only and registers a keyed `tool.call.toolview` for `win_bash`, so
the conversation row uses the same disclosure and terminal primitives as the
official shell tools and shows the command, run state, exit code and
stdout/stderr. It does not participate in execution, arguments, persistent
shell state, background jobs or `replacePwsh`.

## Which shell to use

The preference this plugin installs is a ladder, and it is a Windows ladder:

1. **`win_bash`** for command work. It is the pinned MSYS2 bash, its state
   survives across calls, and the dialect a model writes for it is the dialect
   that runs.
2. **`pwsh`** for the Windows-native work only PowerShell does - cmdlets, the
   registry, Windows services - and as the fallback when a command is not bash.
   The Host resolves it, so a machine with PowerShell 7 installed gets `pwsh`
   and one without gets the Windows PowerShell the platform ships. This package
   carries no PowerShell payload of its own.

While `win_bash` is registered, this plugin withdraws `pwsh` from the
session's tool surface, which is what makes the first rung stick: a model that
can see both shells picks the one it already knows, and nothing in a tool
schema outvotes that habit. The effect is exactly that - a session with one
listed shell - so the mnemonic the `win_bash` description carries is
"hides it rather than forbidding it".

- **Visibility only.** A `pwsh` call a model makes deliberately still runs.
  There is no execution guard and no pre-execute denial: withdrawing the
  fallback rung outright would trade a preference for a capability loss.
- **Per session, never process-wide.** The withdrawal is a scoped tool
  restriction on the sessions this plugin serves. Anything else in the same
  deployment keeps the surface it composed.
- **Only while `win_bash` is actually mounted.** A payload that fails
  verification, a non-Windows host, or a row with `replacePwsh: false` leaves
  `pwsh` exactly where it was. Withdrawing the only usable shell of a
  deployment that ends up with no replacement shell would leave the session
  with neither.
- **Windows only.** On POSIX the host shell is bash, win_bash does not mount,
  and this logic produces no restriction, no listener and no effect at all.
- **Reversible.** Every restriction is lifted when its session is disposed and
  when the plugin unloads, one isolated callback at a time.

Set `replacePwsh: false` to list both shells side by side and advertise the
preference with the tool description alone.

## Availability

The tool registers on any supported Windows x64 host once the vendored payload verifies against its manifest and the row's configuration resolves. Availability follows the platform, the shipped payload and the configuration alone — no preset needs to be declared and no other plugin row needs to be enabled.

A host that is not Windows x64, or a payload that fails verification, refuses the mount with one warning line, and an invalid configuration is rejected before registration. Each leaves `win_bash` unregistered rather than mounting a tool whose every call would fail.

## Install

### From the repository (development)

```sh
git clone https://github.com/zhu1090093659/dsh-web.git
cd dsh-web
pnpm install
pnpm --filter @linxin666/dsh-win-bash build
dsh plugin --profile web add link:$(pwd)/packages/dsh-win-bash
```

The bundle patch marks this package's row disabled on every non-Windows host,
so a POSIX profile can carry the same composition without mounting anything.

## Configuration

| Field | Default | Meaning |
| --- | --- | --- |
| `timeoutMs` | 300000 | Whole-call wall-clock limit in milliseconds (1000..3600000). On expiry the shell is stopped and the next call starts a fresh one. |
| `idleTimeoutMs` | 600000 | Idle lifetime of the persistent shell in milliseconds. Zero disables idle reclamation; nonzero values range from 1000 to 86400000. Each command resets the interval. Expiry stops the shell and its descendants; the next result or error announces the fresh state. |
| `maxStdoutBytes` | 131072 | Visible stdout byte budget (1024..1048576). Output past it is dropped from the front, and the result says so in its text. |
| `maxStderrBytes` | 32768 | Visible stderr byte budget (1024..524288). |
| `enableRunInBackground` | true | Whether `run_in_background` is offered. The parameter is advertised only when this is true and the deployment composes a job registry; a deployment without one never offers it, and a call that asks for it anyway is refused rather than run in the foreground. |
| `description` | built-in | Model-facing tool description; deployments may describe their own environment. |
| `replacePwsh` | true | While this tool is registered, withdraw the host's `pwsh` tool from each session's model-facing surface. Visibility only: a deliberate `pwsh` call still runs. False lists both shells. |

## Tool interface

| Parameter | Required | Meaning |
| --- | --- | --- |
| `command` | yes | The bash command to run, any number of lines. |
| `workdir` | no | Working directory for this command. Omitted keeps the shell's current directory. |
| `timeoutMs` | no | Per-call limit, clamped to the configured ceiling. |
| `run_in_background` | no | Run in a separate pinned bash process and return a job id at once. Offered only while a job registry is composed (see [Configuration](#configuration)). |

The result carries `stdout`, `stderr`, the command's `exitCode`, the
truncation facts for both streams (`stdoutTruncated`, `stderrTruncated`,
`stdoutLostHead`, `stderrLostHead`, `frameOverflow`, and the
`stdoutSpillPath`/`stderrSpillPath` files holding a complete stream), and
`jobId` when the call started a background job.

When a stream was cut, the model-facing text ends with a line such as:

```text
[win_bash: stdout was truncated, only the last 131072 bytes are shown; the beginning was dropped; a middle window was dropped by the frame watch limit]
```

## Background commands

`run_in_background: true` runs the command in its OWN pinned bash process —
the same absolute payload path, the same environment contract, the same
confinement — and returns the job id immediately instead of waiting for the
command. Collect that job with the host's `job_output` and stop it with
`job_kill`.

The separate process is the point, not an implementation detail. The session's
persistent shell lives inside the subprocess provider's managed process range,
and disposing that range terminates every process still running in it, so a
job started with a trailing `&` dies with the shell that started it — on the
  next timeout, the next abort, idle expiry, or the session's disposal. A background command
therefore owns its own process and outlives the call that started it.

- **Its own shell.** Never the session's persistent one, so a background
  command cannot disturb the current directory, the exported variables or the
  history of the foreground shell.
- **Same environment contract.** `PATH` with the payload's `usr/bin` first,
  `MSYSTEM=MSYS`, `TERM=dumb`, `--norc --noprofile`, and `TMPDIR`/`TMP`/`TEMP`
  pointing at a private directory owned by that job.
- **Same mode rule.** A restricted session is refused with the same
  `SANDBOX_UNSUPPORTED` error a foreground call raises, before any process is
  started and before any job is registered.
- **No timeout.** The call returns as soon as the job is registered; the
  command's own lifetime is bounded by `job_kill` and by the session ending.
- **No silent downgrade.** On a deployment that composes no job registry the
  call is refused with `BACKGROUND_UNAVAILABLE` and says so; it is never
  quietly run in the foreground, which would hang the caller for the command's
  whole lifetime and then die with that shell.

## Permissions

The tool resolves the calling session's effective sandbox policy from the same
sandbox-policy service the host's own enforcing families use, and it resolves it
FOR THAT SESSION — a session's own mode outranks the deployment default, so a
session the user restricted cannot reach this shell through the default.

**This tool runs only under `danger-full-access`.** Any other mode is refused
with `SANDBOX_UNSUPPORTED`, before a process is spawned: the pinned MSYS2 bash
cannot start under a restricted token, so confinement cannot produce a working
shell here. Measured on win32 x64 (Windows 10.0.26200) against the real
restricted-token runner: `bash.exe`, `sh.exe`, `dash.exe` and `echo.exe` all die
before `main` with

```text
NtCreateDirectoryObject(\BaseNamedObjects\msys-2.0S5-<hash>): 0xC0000022
```

(exit 3221225794 / 0xC0000142), and system Git for Windows fails identically
(`couldn't create signal pipe, Win32 error 5`). `cmd.exe`, `node.exe` and
`powershell.exe` run confined on that same runner, so the runner is sound and the
limitation belongs to the MSYS runtime.

Refusing is the honest answer, not the cautious one: a shell whose every command
dies before `main` would still be reported as running inside a boundary that
never actually held a command. The refusal names the host's `bash`/`pwsh` tools,
which ARE confined, so a restricted session keeps a route rather than losing one.

This tool offers no per-call escalation argument.

### Remote execution hosts (`0.3.0-rc.2+`)

`win_bash` declares `host: 'bound'`. When a session targets a remote execution host
(`exec.host !== undefined`), the tool does **not** touch the local MSYS2 shell: it
resolves the session's sandbox policy, converts it via `remoteSandboxPolicy`, and
forwards the command through the optional `ctx.execHosts` registry as a
self-contained `/usr/bin/env bash -c` invocation (foreground or `run_in_background`
via `ctx.jobs`). Because the Windows MSYS2 restricted-token limitation does not
apply on remote POSIX hosts, `read-only`, `workspace-write`, and
`danger-full-access` modes are forwarded to and enforced by the remote daemon
(fail-closed when the daemon cannot confine the command). Remote calls are ephemeral
(no persistent shell state across calls, matching `@deepseek-ai/dsh-tool-bash`). Missing
`ctx.execHosts` throws `HostUnavailableError`; remote `win32` targets are refused
with `REMOTE_SHELL_UNSUPPORTED`; invalid remote `workdir` values throw
`ToolArgsError`. Local calls (`exec.host === undefined`) keep the exact
`danger-full-access`-only persistent MSYS2 contract above.

## Payload

The vendored runtime comes from Git for Windows `v2.56.0.windows.2` (the
official upstream release), reduced to the shell, its userland and its exact
DLL closure. Two assets of that release supply it: the MinGit archive
`MinGit-2.56.0.2-64-bit.zip` carries everything except `usr/bin/sleep.exe` and
`usr/bin/seq.exe`, which MinGit does not ship at all and which come from the
same release's full `Git-2.56.0.2-64-bit.tar.bz2`. Every file is registered in
`runtime/win32-x64/checksums.sha256` and every redistributed component's license
text ships beside it. [PROVENANCE.md](PROVENANCE.md) records both source URLs and
digests, the curation rules, the payload inventory and the license mapping.

The tree that runs is a copy, not the packaged one. Windows refuses to rename a
directory that holds a running executable, and pnpm imports a package by
renaming a staging directory over it, so a shell started inside
`node_modules/@linxin666/dsh-win-bash` makes every later update or uninstall of
this package fail with `ERR_PNPM_EPERM` while it runs. The copy is published at
`<DSH_HOME>/win-bash/runtime/<payload key>`, where the key comes from the
checksums manifest: a release that changes only JavaScript reuses the copy
already there, a copy whose bytes disagree with the manifest is rebuilt before
anything runs, and an isolated `DSH_HOME` gets its own cache. When that copy
cannot be written, the verified packaged tree runs instead and one warning line
says so.

Matching the manifest is not enough to make a copy safe to run. A Windows
mandatory integrity label lives in the file's security descriptor, not in its
bytes: a data tree carrying an inheritable Low label gives the copied
`bash.exe` a Low label, and Windows then starts a Low-integrity process even
from a Medium runner. That process cannot write an ordinary Medium workspace or
temp directory. Before a copy is reused, before one is published, and again
after publication, `win_bash` reads the mandatory labels of the directory chain
and of `bash.exe` through the Windows `icacls` SDDL output. A Low or Untrusted
tree is never reused and never spawned from; the payload is published into an
isolated per-user cache root instead (still outside the package), so a stale Low
cache is abandoned rather than kept alive across restarts and updates. This
checks metadata only: it never changes a label, a DACL or a token, and it never
asks the user to lower a workspace label, change the sandbox policy or run DSH
elevated. If no safe cache root exists, the verified packaged tree runs with an
explicit warning; only when even that image is labelled Low does the mount fail
with `unsafe-integrity` and name the `pwsh` fallback. Set
`DSH_WIN_BASH_RUNTIME_HOME` to override the isolated cache root's parent.

## Known limitations

- Windows x64 only. The payload is a Windows MSYS2 build and the tool refuses
  to substitute a bash from `PATH` on any other platform or architecture.
- No ssh client is vendored. The MinGit tree's OpenSSH family is deliberately
  excluded; use the session's own tools for remote work.
- One live shell per session, and the session's shell dies with it. Exit, failure,
  timeout, abort and idle reclamation discard its state; the next call says so.
- A command that prints past the visible budget loses the front of its output.
  The tail is what is kept, and the result says it was cut, how many bytes are
  shown, and where the complete stream is when the provider spilled one.
- A background job is one command in one process: it has no persistent state
  across jobs, and it cannot be promoted from a running foreground call
  (a foreground call that hits `timeoutMs` still stops its shell).
- The published payload normally lives under `<DSH_HOME>/win-bash/runtime/`,
  and in the isolated per-user cache root when that data tree is labelled Low.
  Each distinct payload keeps one directory there, about 16 MiB, and such a
  directory can be deleted while DSH is stopped: the next mount publishes it
  again.

## Follow-up work

- A packaging-time verification script that re-downloads the pinned source
  assets, rebuilds the payload and diffs the result against `checksums.sha256`,
  so a payload refresh is machine-checked rather than hand-reviewed.

## License

Apache-2.0 for this package's own source. The vendored payload keeps its own
licenses (GPL-2.0-or-later and GPL-3.0-or-later among others); see
[PROVENANCE.md](PROVENANCE.md).
