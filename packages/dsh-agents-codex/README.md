# @linxin666/dsh-agents-codex

English | [中文](README.zh.md)

A host-only cordis bundle for DeepSeek Harness that registers the Codex CLI adapter into the dsh-agents agentsHarness service. Installing the plugin makes the `codex` adapter selectable; every harness profile is configured in the agents panel owned by dsh-agents.

## What it does

- Registers the `codex` adapter with the `agentsHarness` service when dsh-agents is active; the plugin has no browser half, no settings card and no HTTP route of its own.
- Declares the `codex-app-server` persistent streaming protocol: launches `codex app-server` with the profile args appended, and dsh-agents drives one JSON-RPC process over stdio so sessions stream progress and accept follow-up messages. The driver applies the profile `model` and `reasoningEffort` through `thread/start` and `turn/start` parameters and resolves `cliProfile` into session-scoped `thread/start.config` overrides, plus permissions through `approvalPolicy` and sandbox settings; the launch carries no model, effort, profile or sandbox flags.
- Keeps the one-shot fallback command line `codex exec --json --sandbox danger-full-access --skip-git-repo-check` for `auto` profiles, adding non-empty `--profile <cliProfile>` and `--model <model>` flags, adding `--config` with a JSON-quoted TOML `model_reasoning_effort=<level>` value when `reasoningEffort` is non-empty, appending the profile args verbatim, and ending with `-` so Codex reads the prompt from standard input. A `manual` profile is refused before a process starts, because the one-shot path cannot ask for permissions.
- Reads the one-shot fallback JSONL event stream: `thread.started` supplies `thread_id` as the session id, the last `item.completed` event whose item type is `agent_message` becomes the run text, and `turn.failed` or `error` events fail the run with `event.message` or `event.error.message`. Non-JSON lines are ignored.
- Fails the one-shot fallback with `the Codex event stream ended without an agent message` when a stream carries no agent message.
- Applies the profile `command`, `model`, `reasoningEffort`, `cliProfile`, `args`, `env`, `cwd`, `transport`, `sshHost`, `permissions` and `timeoutMs` through dsh-agents; the adapter never mutates the profile and ignores `settings`, `settingsPath`, `appDataDir`, `agent`, `sessionMode` and `authMethod`.
- Division with the official on-demand package (`@deepseek-ai/dsh-subagent-codex`): local unattended one-shot delegations without custom overrides can bridge directly to the official provider (whose default permission mode is `never`). This adapter remains responsible for persistent multi-turn app-server sessions, SSH transport, `manual` approval prompts, and per-call overrides.

## Install

```sh
dsh plugin --profile web add @linxin666/dsh-agents-codex@latest
```

The bundle inserts one host row named `dsh-agents-codex`. dsh-agents must be installed and active in the same profile: it owns the `agentsHarness` service and the agents panel, and this adapter appears in the panel adapter list as soon as both rows are mounted.

## Config

Create a harness profile in the agents panel and choose the `codex` adapter. This package stores no configuration of its own; the profile fields below are read by dsh-agents and passed to the adapter.

- `command`: executable to run; blank uses `codex`, and surrounding whitespace is trimmed.
- `model`: applied by the driver as a `thread/start` parameter in app-server sessions and passed as `--model <model>` in the one-shot fallback; a blank model leaves the CLI default.
- `reasoningEffort`: in the one-shot fallback, a trimmed non-empty value becomes `--config` with `model_reasoning_effort=<level>` where `<level>` is `JSON.stringify`-quoted as a TOML string (such as `model_reasoning_effort="high"`); in app-server sessions the host Codex driver passes effort via the `config.model_reasoning_effort` field of `thread/start` and the `effort` field of `turn/start` rather than launch argv.
- `cliProfile`: 1-64 letters, digits, `_` or `-` (matching Codex profile name charset; dots and path separators are refused). Passed as `--profile <name>` in the one-shot `exec` fallback when trimmed non-empty. For persistent `app-server` sessions the host driver reads `<CODEX_HOME>/<cliProfile>.config.toml` (honouring profile/env `CODEX_HOME`), parses TOML without any global profile switch, flattens nested tables into dotted keys and passes them as session-scoped `thread/start.config` overrides alongside `model_reasoning_effort` (explicit Harness `model`/`reasoningEffort` pins win over file defaults). A missing or invalid profile file fails session start explicitly; persistent launch argv never carries `--profile` (`codex app-server` rejects it and `ThreadStartParams` has no `profile` field).
- `settings`: ignored by this adapter; Codex flags do not map `--settings`.
- `settingsPath`: ignored by this adapter; Codex flags do not map `--settings`.
- `appDataDir`: ignored by this adapter; `--app-data-dir` is specific to Antigravity.
- `agent`: ignored by this adapter; no `--agent` flag is added to Codex argv.
- `sessionMode`: ignored by this adapter; Codex sessions use `codex-app-server` JSON-RPC rather than ACP session modes.
- `authMethod`: ignored by this adapter; ACP `authenticate` method selection is not used on `codex-app-server`.
- `args`: appended after the adapter flags in the one-shot fallback and after the `app-server` subcommand in persistent sessions, one argv item per entry, with no shell quoting.
- `permissions`: `auto` (the default) runs app-server sessions with `approvalPolicy` `never` and sandbox `danger-full-access`; `manual` runs them with `approvalPolicy` `on-request` and sandbox `workspace-write`. The one-shot fallback supports `auto` only, uses `danger-full-access`, and refuses a `manual` profile before spawning.
- `env` and `cwd`: applied to the CLI process by dsh-agents; `env` entries add to the inherited environment.
- `transport`, `sshHost` and `timeoutMs`: `local` runs on this host, `ssh` runs through dsh-ssh on the named host, and `timeoutMs` cancels an overlong run.

## Security model

The persistent app-server session follows the profile `permissions` setting, while the one-shot fallback runs with full sandbox access in `auto` mode only and refuses `manual`, so a harness profile must be treated as authority to act in its workspace.

- In the default `auto` mode the app-server session uses `approvalPolicy` `never` and sandbox `danger-full-access`: Codex may read and write files and run commands without approval prompts.
- In `manual` mode the app-server session uses `approvalPolicy` `on-request` and sandbox `workspace-write`, so approval requests are surfaced by dsh-agents instead of being auto-approved.
- The one-shot fallback passes `--sandbox danger-full-access` only in `auto` mode: Codex may read and write files and run commands without approval prompts; a `manual` profile is refused before a process starts.
- An `ssh` profile runs the same protocol or command on the remote host through dsh-ssh with the same permission mode.
- This plugin builds argv and parses output only; it adds no shell, no network route, no credential storage and no settings surface.

## Known limitations

- Requires dsh-agents to be installed and serving the `agentsHarness` service; without it the row mounts idle and the adapter is never registered.
- Codex must already be installed and resolvable through the profile `command` or `PATH`; this package bundles no CLI and installs no runtime dependency.
- Runs the CLI non-interactively: login flows and slash commands are unavailable; approval prompts exist only in `manual` mode over the persistent app-server session.
- Model, reasoning effort, CLI profile and permissions travel through app-server JSON-RPC parameters rather than argv in persistent sessions; the one-shot fallback passes `--profile <name>`, `--model <model>`, `model_reasoning_effort` config and `--sandbox danger-full-access` in `auto` mode only.
- The one-shot fallback reads only `thread.started`, `item.completed` agent messages, `turn.failed` and `error` events; other event types and non-JSON lines are ignored.
- The adapter adds no shell quoting; each `args` entry is one argv value and shell syntax is never interpreted.

## License

Apache-2.0.
