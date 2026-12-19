# @linxin666/dsh-agents-antigravity

English | [中文](README.zh.md)

A host-only cordis bundle for DeepSeek Harness that registers the Antigravity CLI adapter into the dsh-agents agentsHarness service. Installing the plugin makes the `antigravity` adapter selectable; every harness profile is configured in the agents panel owned by dsh-agents.

## What it does

- Registers the `antigravity` adapter with the `agentsHarness` service when dsh-agents is active; the plugin has no browser half, no settings card and no HTTP route of its own.
- Declares the `acp` persistent streaming protocol: launches `agy acp` with the profile args appended, and dsh-agents drives one ACP session over stdio so sessions stream progress and accept follow-up messages. Prompts and model selection travel over ACP, the driver applies the profile model as an ACP session config option, and the launch carries no `--prompt`, `-p` or `--model` flags.
- Keeps the one-shot fallback command line `agy --prompt=<prompt> --output-format json --dangerously-skip-permissions` for `auto` profiles, adding `--model <model>` when the profile names a non-empty model and appending the profile args verbatim. The fallback sends the prompt as one `--prompt=<prompt>` argv token and no stdin. A `manual` profile is refused before a process starts, because the one-shot path cannot ask for permissions.
- Reads the one-shot fallback JSON result envelope: a `SUCCESS` status, or an absent status with no error, becomes `ok` with the `response` text, and `conversation_id` is reported as the session id when present.
- Fails the one-shot fallback with the envelope `error`, or `Antigravity reported status "<status>"` when the status is not `SUCCESS` and no error field is present. Output that is not a JSON envelope fails with the first stderr line or a fixed message.
- Applies the profile `command`, `model`, `args`, `env`, `cwd`, `transport`, `sshHost`, `permissions` and `timeoutMs` through dsh-agents; the adapter never mutates the profile.

## Install

```sh
dsh plugin --profile web add @linxin666/dsh-agents-antigravity@latest
```

The bundle inserts one host row named `dsh-agents-antigravity`. dsh-agents must be installed and active in the same profile: it owns the `agentsHarness` service and the agents panel, and this adapter appears in the panel adapter list as soon as both rows are mounted.

## Config

Create a harness profile in the agents panel and choose the `antigravity` adapter. This package stores no configuration of its own; the profile fields below are read by dsh-agents and passed to the adapter.

- `command`: executable to run; blank uses `agy`, and surrounding whitespace is trimmed.
- `model`: applied by the driver as an ACP session config option in ACP sessions and passed as `--model <model>` in the one-shot fallback; a blank model leaves the CLI default.
- `args`: appended after the `acp` subcommand in ACP sessions and after the adapter flags in the one-shot fallback, one argv item per entry, with no shell quoting.
- `permissions`: `auto` (the default) lets the dsh-agents ACP client answer permission requests automatically; `manual` surfaces them in the panel.
- `env` and `cwd`: applied to the CLI process by dsh-agents; `env` entries add to the inherited environment.
- `transport`, `sshHost` and `timeoutMs`: `local` runs on this host, `ssh` runs through dsh-ssh on the named host, and `timeoutMs` cancels an overlong run.

## Security model

ACP permission requests follow the profile `permissions` setting, and the one-shot fallback runs with full permissions in `auto` mode only and refuses `manual`, so a harness profile must be treated as authority to act in its workspace.

- In the default `auto` mode the dsh-agents ACP client answers permission requests automatically: tool use proceeds without confirmation prompts.
- In `manual` mode permission requests are surfaced by dsh-agents instead of being auto-approved.
- The one-shot fallback passes `--dangerously-skip-permissions` only in `auto` mode: Antigravity may read and write files and run commands without confirmation prompts; a `manual` profile is refused before a process starts.
- An `ssh` profile runs the same protocol or command on the remote host through dsh-ssh with the same permission mode.
- This plugin builds argv and parses output only; it adds no shell, no network route, no credential storage and no settings surface.

## Known limitations

- Requires dsh-agents to be installed and serving the `agentsHarness` service; without it the row mounts idle and the adapter is never registered.
- Antigravity must already be installed and resolvable through the profile `command` or `PATH`; this package bundles no CLI and installs no runtime dependency.
- Runs the CLI non-interactively: login flows and slash commands are unavailable; permission prompts appear only in `manual` mode over the ACP session.
- Model selection in ACP sessions travels as an ACP session config option rather than argv, and `agy acp` has no `--model` flag; the one-shot fallback passes `--model <model>` in `auto` mode only.
- In the one-shot fallback the prompt travels as one `--prompt=<prompt>` argv token, so very large prompts are bounded by the operating system argument limit; dsh-agents caps a harness prompt at 32000 characters.
- The one-shot fallback expects standard output to be one JSON result envelope; warnings mixed into stdout or a changed envelope shape fail the run instead of being guessed.

## License

Apache-2.0.
