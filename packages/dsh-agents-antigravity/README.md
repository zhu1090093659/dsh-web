# @linxin666/dsh-agents-antigravity

English | [中文](README.zh.md)

A host-only cordis bundle for DeepSeek Harness that registers the Antigravity CLI adapter into the dsh-agents agentsHarness service. Installing the plugin makes the `antigravity` adapter selectable; every harness profile is configured in the agents panel owned by dsh-agents.

## What it does

- Registers the `antigravity` adapter with the `agentsHarness` service when dsh-agents is active; the plugin has no browser half, no settings card and no HTTP route of its own.
- Declares the `acp` persistent streaming protocol: launches `agy` with optional root `--settings`, then `acp`, then optional `--app-data-dir` and `--agent`, with the profile args last, and dsh-agents drives one ACP session over stdio so sessions stream progress and accept follow-up messages. Prompts, model selection and reasoning effort travel over ACP through session config options applied by the driver, so the launch carries no `--prompt`, `-p`, `--model` or `--effort` flags. When neither `settings` nor a non-blank `settingsPath` is set, `acp` is `argv[1]` right after the command, keeping wrapper scripts that check `user_args[0] === "acp"` working.
- Keeps the one-shot fallback command line `agy --prompt=<prompt> --output-format json --dangerously-skip-permissions` for `auto` profiles, adding non-empty `--settings`, `--app-data-dir`, `--model`, `--effort` and `--agent` flags in that order before appending the profile args verbatim. The fallback sends the prompt as one `--prompt=<prompt>` argv token and no stdin. A `manual` profile is refused before a process starts, because the one-shot path cannot ask for permissions.
- Reads the one-shot fallback JSON result envelope: a `SUCCESS` status, or an absent status with no error, becomes `ok` with the `response` text, and `conversation_id` is reported as the session id when present.
- Fails the one-shot fallback with the envelope `error`, or `Antigravity reported status "<status>"` when the status is not `SUCCESS` and no error field is present. Output that is not a JSON envelope fails with the first stderr line or a fixed message.
- Applies the profile `command`, `model`, `reasoningEffort`, `agent`, `settings`, `settingsPath`, `appDataDir`, `args`, `env`, `cwd`, `transport`, `sshHost`, `permissions` and `timeoutMs` through dsh-agents, and the dsh-agents ACP driver applies `sessionMode` and `authMethod` over ACP; the adapter never mutates the profile and ignores `cliProfile`.

## Install

```sh
dsh plugin --profile web add @linxin666/dsh-agents-antigravity@latest
```

The bundle inserts one host row named `dsh-agents-antigravity`. dsh-agents must be installed and active in the same profile: it owns the `agentsHarness` service and the agents panel, and this adapter appears in the panel adapter list as soon as both rows are mounted.

## Config

Create a harness profile in the agents panel and choose the `antigravity` adapter. This package stores no configuration of its own; the profile fields below are read by dsh-agents and passed to the adapter.

- `command`: executable to run; blank uses `agy`, and surrounding whitespace is trimmed.
- `model`: applied by the driver as an ACP session config option in ACP sessions and passed as `--model <model>` in the one-shot fallback; a blank model leaves the CLI default.
- `reasoningEffort`: passed as `--effort <level>` in the one-shot fallback when trimmed non-empty; in ACP sessions the dsh-agents ACP driver applies it via `session/set_config_option` on the advertised effort option because `agy acp` rejects `--effort` after the subcommand, and a non-blank value fails session startup if the ACP session advertises no effort option.
- `agent`: passed as `--agent <name>` when trimmed non-empty in both paths: after `--effort` in the one-shot fallback and after `acp` in the ACP launch (`agy acp` accepts `--agent`).
- `settings`: a JSON object serialized as `--settings <json>`; in the one-shot fallback it follows the fixed flags, and in ACP sessions it precedes `acp` as a root `agy` flag because `agy acp` rejects `--settings` after the subcommand. Takes precedence over `settingsPath`.
- `settingsPath`: used only when `settings` is not an object; the trimmed non-empty file path is passed as `--settings <path>` at the same position as inline `settings`.
- `appDataDir`: passed as `--app-data-dir <dir>` when trimmed non-empty in both paths, isolating login, settings and state directories; in ACP sessions it follows `acp`, which accepts the flag.
- `sessionMode`: applied by the dsh-agents ACP driver in ACP sessions as the initial session mode via the ACP `mode` config option or `session/set_mode`; requires the session to advertise a mode selector and is not placed in adapter argv.
- `authMethod`: explicit ACP `authenticate` methodId tried first by the dsh-agents ACP driver when `session/new` requires authentication; omitted means automatic selection among non-terminal advertised methods, and it is not placed in adapter argv.
- `cliProfile`: ignored by this adapter.
- `args`: appended at the end of argv in both paths (after `acp` and the `--app-data-dir` / `--agent` flags in ACP sessions), one argv item per entry, with no shell quoting.
- `permissions`: `auto` (the default) lets the dsh-agents ACP client answer permission requests automatically; `manual` surfaces them in the panel.
- `env` and `cwd`: applied to the CLI process by dsh-agents; `env` entries add to the inherited environment.
- `transport`, `sshHost` and `timeoutMs`: `local` runs on this host, `ssh` runs through dsh-ssh on the named host, and `timeoutMs` cancels an overlong run.

## Security model

ACP permission requests follow the profile `permissions` setting, and the one-shot fallback runs with full permissions in `auto` mode only and refuses `manual`, so a harness profile must be treated as authority to act in its workspace. Setting `appDataDir` switches which login credentials, settings and state directories the CLI reads, and `settings` or `settingsPath` override CLI settings such as permission rules.

- In the default `auto` mode the dsh-agents ACP client answers permission requests automatically: tool use proceeds without confirmation prompts.
- In `manual` mode permission requests are surfaced by dsh-agents instead of being auto-approved.
- The one-shot fallback passes `--dangerously-skip-permissions` only in `auto` mode: Antigravity may read and write files and run commands without confirmation prompts; a `manual` profile is refused before a process starts.
- An `ssh` profile runs the same protocol or command on the remote host through dsh-ssh with the same permission mode.
- This plugin builds argv and parses output only; it adds no shell, no network route, no credential storage and no settings surface.

## Known limitations

- Requires dsh-agents to be installed and serving the `agentsHarness` service; without it the row mounts idle and the adapter is never registered.
- Antigravity must already be installed and resolvable through the profile `command` or `PATH`; this package bundles no CLI and installs no runtime dependency.
- Runs the CLI non-interactively: login flows and slash commands are unavailable; permission prompts appear only in `manual` mode over the ACP session.
- Model and reasoning effort selection in ACP sessions travel as ACP session config options rather than argv because `agy acp` rejects `--model` and `--effort` after the subcommand, and `agy acp` likewise rejects `--settings` after `acp` so settings are passed to root `agy` before `acp`; the one-shot fallback passes `--model <model>` and `--effort <level>` in `auto` mode only.
- In the one-shot fallback the prompt travels as one `--prompt=<prompt>` argv token, so very large prompts are bounded by the operating system argument limit; dsh-agents caps a harness prompt at 32000 characters.
- The one-shot fallback expects standard output to be one JSON result envelope; warnings mixed into stdout or a changed envelope shape fail the run instead of being guessed.

## License

Apache-2.0.
