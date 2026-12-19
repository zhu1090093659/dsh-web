# @linxin666/dsh-agents-claude-code

English | [中文](README.zh.md)

A host-only cordis bundle for DeepSeek Harness that registers the Claude Code CLI adapter into the dsh-agents agentsHarness service. Installing the plugin makes the `claude-code` adapter selectable; every harness profile is configured in the agents panel owned by dsh-agents.

## What it does

- Registers the `claude-code` adapter with the `agentsHarness` service when dsh-agents is active; the plugin has no browser half, no settings card and no HTTP route of its own.
- Builds the headless command line `claude -p --output-format json --dangerously-skip-permissions`, adding `--model <model>` when the profile names a non-empty model and appending the profile args verbatim.
- Sends the prompt on standard input, so the runner never puts prompt text on the command line.
- Reads the JSON result envelope on stdout: a success becomes `ok` with the `result` text, `is_error` true becomes a failure whose error is the `result` text or the reported subtype, and `session_id` is reported as the session id when present. Output that is not a result envelope fails with the first stderr line or a fixed message.
- Applies the profile `command`, `model`, `args`, `env`, `cwd`, `transport`, `sshHost` and `timeoutMs` through dsh-agents; the adapter never mutates the profile.

## Install

```sh
dsh plugin --profile web add @linxin666/dsh-agents-claude-code@latest
```

The bundle inserts one host row named `dsh-agents-claude-code`. dsh-agents must be installed and active in the same profile: it owns the `agentsHarness` service and the agents panel, and this adapter appears in the panel adapter list as soon as both rows are mounted.

## Config

Create a harness profile in the agents panel and choose the `claude-code` adapter. This package stores no configuration of its own; the profile fields below are read by dsh-agents and passed to the adapter.

- `command`: executable to run; blank uses `claude`, and surrounding whitespace is trimmed.
- `model`: passed as `--model <model>` when non-empty; a blank model leaves the CLI default.
- `args`: appended after the adapter flags, one argv item per entry, with no shell quoting.
- `env` and `cwd`: applied to the CLI process by dsh-agents; `env` entries add to the inherited environment.
- `transport`, `sshHost` and `timeoutMs`: `local` runs on this host, `ssh` runs through dsh-ssh on the named host, and `timeoutMs` cancels an overlong run.

## Security model

The adapter starts Claude Code unattended with full permissions, so a harness profile must be treated as authority to act in its workspace without asking for approval.

- Every invocation passes `--dangerously-skip-permissions`: Claude Code may read and write files and run commands without confirmation prompts.
- An `ssh` profile runs the same unattended command on the remote host through dsh-ssh with the same permissions.
- This plugin builds argv and parses output only; it adds no shell, no network route, no credential storage and no settings surface.

## Known limitations

- Requires dsh-agents to be installed and serving the `agentsHarness` service; without it the row mounts idle and the adapter is never registered.
- Claude Code must already be installed and resolvable through the profile `command` or `PATH`; this package bundles no CLI and installs no runtime dependency.
- Headless runs only: interactive approval prompts, login flows and slash commands are unavailable.
- Standard output must be one JSON result envelope; warnings mixed into stdout or a changed envelope shape fail the run instead of being guessed.
- The adapter adds no shell quoting; each `args` entry is one argv value and shell syntax is never interpreted.

## License

Apache-2.0.
