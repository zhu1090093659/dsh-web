# @linxin666/dsh-agents-antigravity

English | [中文](README.zh.md)

A host-only cordis bundle for DeepSeek Harness that registers the Antigravity CLI adapter into the dsh-agents agentsHarness service. Installing the plugin makes the `antigravity` adapter selectable; every harness profile is configured in the agents panel owned by dsh-agents.

## What it does

- Registers the `antigravity` adapter with the `agentsHarness` service when dsh-agents is active; the plugin has no browser half, no settings card and no HTTP route of its own.
- Builds the headless command line `agy --prompt=<prompt> --output-format json --dangerously-skip-permissions`, adding `--model <model>` when the profile names a non-empty model and appending the profile args verbatim. The prompt is one `--prompt=<prompt>` argv token and no stdin is sent.
- Reads the JSON result envelope: a `SUCCESS` status, or an absent status with no error, becomes `ok` with the `response` text, and `conversation_id` is reported as the session id when present.
- Fails with the envelope `error`, or `Antigravity reported status "<status>"` when the status is not `SUCCESS` and no error field is present. Output that is not a JSON envelope fails with the first stderr line or a fixed message.
- Applies the profile `command`, `model`, `args`, `env`, `cwd`, `transport`, `sshHost` and `timeoutMs` through dsh-agents; the adapter never mutates the profile.

## Install

```sh
dsh plugin --profile web add @linxin666/dsh-agents-antigravity@latest
```

The bundle inserts one host row named `dsh-agents-antigravity`. dsh-agents must be installed and active in the same profile: it owns the `agentsHarness` service and the agents panel, and this adapter appears in the panel adapter list as soon as both rows are mounted.

## Config

Create a harness profile in the agents panel and choose the `antigravity` adapter. This package stores no configuration of its own; the profile fields below are read by dsh-agents and passed to the adapter.

- `command`: executable to run; blank uses `agy`, and surrounding whitespace is trimmed.
- `model`: passed as `--model <model>` when non-empty; a blank model leaves the CLI default.
- `args`: appended after the adapter flags, one argv item per entry, with no shell quoting.
- `env` and `cwd`: applied to the CLI process by dsh-agents; `env` entries add to the inherited environment.
- `transport`, `sshHost` and `timeoutMs`: `local` runs on this host, `ssh` runs through dsh-ssh on the named host, and `timeoutMs` cancels an overlong run.

## Security model

The adapter starts Antigravity unattended with full permissions, so a harness profile must be treated as authority to act in its workspace without asking for approval.

- Every invocation passes `--dangerously-skip-permissions`: Antigravity may read and write files and run commands without confirmation prompts.
- An `ssh` profile runs the same unattended command on the remote host through dsh-ssh with the same permissions.
- This plugin builds argv and parses output only; it adds no shell, no network route, no credential storage and no settings surface.

## Known limitations

- Requires dsh-agents to be installed and serving the `agentsHarness` service; without it the row mounts idle and the adapter is never registered.
- Antigravity must already be installed and resolvable through the profile `command` or `PATH`; this package bundles no CLI and installs no runtime dependency.
- Headless runs only: interactive approval prompts, login flows and slash commands are unavailable.
- The prompt travels as one `--prompt=<prompt>` argv token, so very large prompts are bounded by the operating system argument limit; dsh-agents caps a harness prompt at 32000 characters.
- Standard output must be one JSON result envelope; warnings mixed into stdout or a changed envelope shape fail the run instead of being guessed.

## License

Apache-2.0.
