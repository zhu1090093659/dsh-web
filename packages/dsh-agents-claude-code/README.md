# @linxin666/dsh-agents-claude-code

English | [中文](README.zh.md)

A host-only cordis bundle for DeepSeek Harness that registers the Claude Code CLI adapter into the dsh-agents agentsHarness service. Installing the plugin makes the `claude-code` adapter selectable; every harness profile is configured in the agents panel owned by dsh-agents.

## What it does

- Registers the `claude-code` adapter with the `agentsHarness` service when dsh-agents is active; the plugin has no browser half, no settings card and no HTTP route of its own.
- Declares the `claude-stream-json` persistent streaming protocol: launches `claude -p --output-format stream-json --verbose --input-format stream-json --include-partial-messages` with the permission flags, optional `--model`, `--effort`, `--agent` and `--settings` flags from the profile, and the profile args, and dsh-agents drives one long-lived process over stdin/stdout NDJSON so sessions stream progress (including partial message events) and accept follow-up messages. No prompt is placed in argv.
- Permission flags follow the profile `permissions` setting: absent or `auto` passes `--dangerously-skip-permissions`, while `manual` passes `--permission-prompt-tool=stdio --permission-mode default`.
- Keeps the one-shot fallback command line `claude -p --output-format json --dangerously-skip-permissions` for `auto` profiles, adding non-empty `--model <model>`, `--effort <level>`, `--agent <name>` and `--settings <file-or-json>` flags after the fixed flags before appending the profile args verbatim; the fallback sends the prompt on standard input. A `manual` profile is refused before a process starts, because the one-shot path cannot ask for permissions.
- Reads the one-shot JSON result envelope on stdout: a success becomes `ok` with the `result` text, `is_error` true becomes a failure whose error is the `result` text or the reported subtype, and `session_id` is reported as the session id when present. Output that is not a result envelope fails with the first stderr line or a fixed message.
- Applies the profile `command`, `model`, `reasoningEffort`, `agent`, `settings`, `settingsPath`, `args`, `env`, `cwd`, `transport`, `sshHost`, `permissions` and `timeoutMs` through dsh-agents; the adapter never mutates the profile and ignores `cliProfile`, `appDataDir`, `sessionMode` and `authMethod`.
- Division with the official on-demand package (`@deepseek-ai/dsh-subagent-claude-code`): local unattended one-shot delegations without custom overrides can bridge directly to the official provider (whose default permission mode is `dontAsk`). This adapter remains responsible for persistent multi-turn streaming, SSH transport, `manual` approval prompts, and per-call overrides.

## Install

```sh
dsh plugin --profile web add @linxin666/dsh-agents-claude-code@latest
```

The bundle inserts one host row named `dsh-agents-claude-code`. dsh-agents must be installed and active in the same profile: it owns the `agentsHarness` service and the agents panel, and this adapter appears in the panel adapter list as soon as both rows are mounted.

## Config

Create a harness profile in the agents panel and choose the `claude-code` adapter. This package stores no configuration of its own; the profile fields below are read by dsh-agents and passed to the adapter.

- `command`: executable to run; blank uses `claude`, and surrounding whitespace is trimmed.
- `model`: passed as `--model <model>` when non-empty in both the persistent launch and the one-shot fallback; a blank model leaves the CLI default.
- `reasoningEffort`: passed as `--effort <level>` in both the persistent launch and the one-shot fallback when trimmed non-empty (Claude Code levels include `low`, `medium`, `high`, `xhigh` and `max`); blank leaves the CLI default.
- `agent`: passed as `--agent <name>` in both the persistent launch and the one-shot fallback when trimmed non-empty, selecting a Claude Code sub-agent; blank omits the flag.
- `settings`: a JSON object serialized with `JSON.stringify` and passed as `--settings <json>` in both paths; takes precedence over `settingsPath`, and Claude Code gives inline `--settings` JSON higher precedence than user `settings.json`.
- `settingsPath`: used only when `settings` is not an object; the trimmed non-empty path is passed as `--settings <path>` in both paths.
- `cliProfile`: ignored by this adapter; Claude Code has no vendor profile flag mapped here.
- `appDataDir`: ignored by this adapter; only Antigravity maps it to `--app-data-dir`.
- `sessionMode`: ignored by this adapter; Claude Code sessions run over `claude-stream-json` rather than ACP, so no session mode is sent.
- `authMethod`: ignored by this adapter; ACP authentication method selection is not used on the `claude-stream-json` path.
- `args`: appended after the adapter flags, one argv item per entry, with no shell quoting.
- `permissions`: `auto` (the default) passes `--dangerously-skip-permissions`; `manual` passes `--permission-prompt-tool=stdio --permission-mode default` so permission requests travel over the streaming protocol and are surfaced by dsh-agents. A `manual` profile refuses the one-shot fallback instead of skipping permissions.
- `env` and `cwd`: applied to the CLI process by dsh-agents; `env` entries add to the inherited environment.
- `transport`, `sshHost` and `timeoutMs`: `local` runs on this host, `ssh` runs through dsh-ssh on the named host, and `timeoutMs` cancels an overlong run.

## Security model

Permission handling comes from the profile `permissions` setting (absent means `auto`), so a harness profile must be scoped to the workspace it is allowed to act in. Profile `settings` or `settingsPath` are passed directly to Claude Code and can alter its hooks or permission rules, and `agent` selects a sub-agent definition.

- In the default `auto` mode every persistent launch passes `--dangerously-skip-permissions`: Claude Code may read and write files and run commands without confirmation prompts.
- In `manual` mode the persistent launch passes `--permission-prompt-tool=stdio --permission-mode default` instead of `--dangerously-skip-permissions`, so permission requests travel over the protocol and are surfaced by dsh-agents.
- The one-shot fallback runs unattended with `--dangerously-skip-permissions` only in `auto` mode; a `manual` profile is refused before a process starts. An `ssh` profile runs the same protocol or command on the remote host through dsh-ssh with the same permission mode.
- This plugin builds argv and parses output only; it adds no shell, no network route, no credential storage and no settings surface.

## Known limitations

- Requires dsh-agents to be installed and serving the `agentsHarness` service; without it the row mounts idle and the adapter is never registered.
- Claude Code must already be installed and resolvable through the profile `command` or `PATH`; this package bundles no CLI and installs no runtime dependency.
- Runs headless only: login flows and slash commands are unavailable; permission prompts exist only in `manual` mode over the persistent protocol.
- The one-shot fallback expects standard output to be one JSON result envelope; warnings mixed into stdout or a changed envelope shape fail the run instead of being guessed.
- The adapter adds no shell quoting; each `args` entry is one argv value and shell syntax is never interpreted.

## License

Apache-2.0.
