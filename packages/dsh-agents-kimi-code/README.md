# @linxin666/dsh-agents-kimi-code

English | [中文](README.zh.md)

A host-only cordis bundle for DeepSeek Harness that registers the Kimi Code CLI adapter into the dsh-agents agentsHarness service. Installing the plugin makes the `kimi-code` adapter selectable; every harness profile is configured in the agents panel owned by dsh-agents.

## What it does

- Registers the `kimi-code` adapter with the `agentsHarness` service when dsh-agents is active; the plugin has no browser half, no settings card and no HTTP route of its own.
- Builds the headless command line `kimi --prompt=<prompt> --output-format stream-json`, adding `--model <model>` when the profile names a non-empty model and appending the profile args verbatim. The prompt is one `--prompt=<prompt>` argv token and no stdin is sent; print mode already runs with Kimi Code's non-interactive auto permission, so the conflicting `--auto` flag is never passed.
- Reads the JSONL event stream: `session.resume_hint` supplies `session_id` as the session id, and the last assistant event with non-empty string content and no or empty `tool_calls` becomes the run text, falling back to the last assistant message with string content. Non-JSON lines are ignored.
- Fails with `the Kimi Code event stream ended without an assistant message` when a stream carries no assistant message.
- Applies the profile `command`, `model`, `args`, `env`, `cwd`, `transport`, `sshHost` and `timeoutMs` through dsh-agents; the adapter never mutates the profile.

## Install

```sh
dsh plugin --profile web add @linxin666/dsh-agents-kimi-code@latest
```

The bundle inserts one host row named `dsh-agents-kimi-code`. dsh-agents must be installed and active in the same profile: it owns the `agentsHarness` service and the agents panel, and this adapter appears in the panel adapter list as soon as both rows are mounted.

## Config

Create a harness profile in the agents panel and choose the `kimi-code` adapter. This package stores no configuration of its own; the profile fields below are read by dsh-agents and passed to the adapter.

- `command`: executable to run; blank uses `kimi`, and surrounding whitespace is trimmed.
- `model`: passed as `--model <model>` when non-empty; a blank model leaves the CLI default.
- `args`: appended after the adapter flags, one argv item per entry, with no shell quoting.
- `env` and `cwd`: applied to the CLI process by dsh-agents; `env` entries add to the inherited environment.
- `transport`, `sshHost` and `timeoutMs`: `local` runs on this host, `ssh` runs through dsh-ssh on the named host, and `timeoutMs` cancels an overlong run.

## Security model

The adapter starts Kimi Code unattended in automatic mode, so a harness profile must be treated as authority to act in its workspace without asking for approval.

- Print mode (`--prompt`) runs with Kimi Code's automatic non-interactive permission mode: tool use proceeds without confirmation prompts.
- An `ssh` profile runs the same unattended command on the remote host through dsh-ssh with the same permissions.
- This plugin builds argv and parses output only; it adds no shell, no network route, no credential storage and no settings surface.

## Known limitations

- Requires dsh-agents to be installed and serving the `agentsHarness` service; without it the row mounts idle and the adapter is never registered.
- Kimi Code must already be installed and resolvable through the profile `command` or `PATH`; this package bundles no CLI and installs no runtime dependency.
- Headless runs only: interactive approval prompts, login flows and slash commands are unavailable.
- The prompt travels as one `--prompt=<prompt>` argv token, so very large prompts are bounded by the operating system argument limit; dsh-agents caps a harness prompt at 32000 characters.
- The adapter adds no shell quoting; each `args` entry is one argv value and shell syntax is never interpreted.

## License

Apache-2.0.
