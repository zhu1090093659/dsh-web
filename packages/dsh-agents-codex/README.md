# @linxin666/dsh-agents-codex

English | [中文](README.zh.md)

A host-only cordis bundle for DeepSeek Harness that registers the Codex CLI adapter into the dsh-agents agentsHarness service. Installing the plugin makes the `codex` adapter selectable; every harness profile is configured in the agents panel owned by dsh-agents.

## What it does

- Registers the `codex` adapter with the `agentsHarness` service when dsh-agents is active; the plugin has no browser half, no settings card and no HTTP route of its own.
- Declares the `codex-app-server` persistent streaming protocol: launches `codex app-server` with the profile args appended, and dsh-agents drives one JSON-RPC process over stdio so sessions stream progress and accept follow-up messages. The driver applies the profile model through `thread/start` parameters and permissions through `approvalPolicy` and sandbox settings; the launch carries no model or sandbox flags.
- Keeps the one-shot fallback command line `codex exec --json --sandbox danger-full-access --skip-git-repo-check` for `auto` profiles, adding `--model <model>` when the profile names a non-empty model, appending the profile args verbatim, and ending with `-` so Codex reads the prompt from standard input. A `manual` profile is refused before a process starts, because the one-shot path cannot ask for permissions.
- Reads the one-shot fallback JSONL event stream: `thread.started` supplies `thread_id` as the session id, the last `item.completed` event whose item type is `agent_message` becomes the run text, and `turn.failed` or `error` events fail the run with `event.message` or `event.error.message`. Non-JSON lines are ignored.
- Fails the one-shot fallback with `the Codex event stream ended without an agent message` when a stream carries no agent message.
- Applies the profile `command`, `model`, `args`, `env`, `cwd`, `transport`, `sshHost`, `permissions` and `timeoutMs` through dsh-agents; the adapter never mutates the profile.

## Install

```sh
dsh plugin --profile web add @linxin666/dsh-agents-codex@latest
```

The bundle inserts one host row named `dsh-agents-codex`. dsh-agents must be installed and active in the same profile: it owns the `agentsHarness` service and the agents panel, and this adapter appears in the panel adapter list as soon as both rows are mounted.

## Config

Create a harness profile in the agents panel and choose the `codex` adapter. This package stores no configuration of its own; the profile fields below are read by dsh-agents and passed to the adapter.

- `command`: executable to run; blank uses `codex`, and surrounding whitespace is trimmed.
- `model`: applied by the driver as a `thread/start` parameter in app-server sessions and passed as `--model <model>` in the one-shot fallback; a blank model leaves the CLI default.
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
- Model selection and permissions travel through app-server JSON-RPC parameters rather than argv in persistent sessions; the one-shot fallback passes `--model <model>` and `--sandbox danger-full-access` in `auto` mode only.
- The one-shot fallback reads only `thread.started`, `item.completed` agent messages, `turn.failed` and `error` events; other event types and non-JSON lines are ignored.
- The adapter adds no shell quoting; each `args` entry is one argv value and shell syntax is never interpreted.

## License

Apache-2.0.
