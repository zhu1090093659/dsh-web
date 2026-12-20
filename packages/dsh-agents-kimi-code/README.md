# @linxin666/dsh-agents-kimi-code

English | [中文](README.zh.md)

A host-only cordis bundle for DeepSeek Harness that registers the Kimi Code CLI adapter into the dsh-agents agentsHarness service. Installing the plugin makes the `kimi-code` adapter selectable; every harness profile is configured in the agents panel owned by dsh-agents.

## What it does

- Registers the `kimi-code` adapter with the `agentsHarness` service when dsh-agents is active; the plugin has no browser half, no settings card and no HTTP route of its own.
- Declares the `acp` persistent streaming protocol: launches `kimi acp` with the profile args appended, and dsh-agents drives one ACP session over stdio so sessions stream progress and accept follow-up messages. Prompts and model selection travel over ACP, the driver applies the profile model and `reasoningEffort` through ACP session config options and `sessionMode` as the ACP session mode, and the launch carries no `--prompt`, `-p` or `--auto` flags.
- Keeps the one-shot fallback command line `kimi --prompt=<prompt> --output-format stream-json`, adding `--model <model>` when the profile names a non-empty model and appending the profile args verbatim. The fallback sends the prompt as one `--prompt=<prompt>` argv token and no stdin; print mode already runs with Kimi Code's non-interactive auto permission, so the conflicting `--auto` flag is never passed.
- Reads the one-shot fallback JSONL event stream: `session.resume_hint` supplies `session_id` as the session id, and the last assistant event with non-empty string content and no or empty `tool_calls` becomes the run text, falling back to the last assistant message with string content. Non-JSON lines are ignored.
- Fails the one-shot fallback with `the Kimi Code event stream ended without an assistant message` when a stream carries no assistant message.
- Applies the profile `command`, `model`, `args`, `env`, `cwd`, `transport`, `sshHost`, `permissions` and `timeoutMs` through dsh-agents; `reasoningEffort`, `sessionMode` and `authMethod` are handled by the dsh-agents ACP driver rather than adapter argv, and `cliProfile`, `settings`, `settingsPath`, `appDataDir` and `agent` are ignored. The adapter never mutates the profile.

## Install

```sh
dsh plugin --profile web add @linxin666/dsh-agents-kimi-code@latest
```

The bundle inserts one host row named `dsh-agents-kimi-code`. dsh-agents must be installed and active in the same profile: it owns the `agentsHarness` service and the agents panel, and this adapter appears in the panel adapter list as soon as both rows are mounted.

## Config

Create a harness profile in the agents panel and choose the `kimi-code` adapter. This package stores no configuration of its own; the profile fields below are read by dsh-agents and passed to the adapter.

- `command`: executable to run; blank uses `kimi`, and surrounding whitespace is trimmed.
- `model`: applied by the driver as an ACP session config option in ACP sessions and passed as `--model <model>` in the one-shot fallback; a blank model leaves the CLI default.
- `reasoningEffort`: applied by the dsh-agents ACP driver through `session/set_config_option` on the advertised effort option in ACP sessions (a non-blank value fails session startup if no effort option is advertised); the one-shot fallback argv builder does not read it and adds no effort flag.
- `sessionMode`: applied by the dsh-agents ACP driver in ACP sessions as the initial session mode via the ACP `mode` config option or `session/set_mode` (requires an advertised mode selector); the one-shot fallback argv builder does not read it.
- `authMethod`: explicit ACP `authenticate` methodId tried first by the dsh-agents ACP driver when `session/new` requires authentication (omitted means automatic selection among non-terminal advertised methods); adapter argv builders do not read it.
- `cliProfile`: ignored by this adapter; no vendor `--profile` flag is added to `kimi` argv.
- `settings`: ignored by this adapter; not passed to `kimi` in either path.
- `settingsPath`: ignored by this adapter; not passed to `kimi` in either path.
- `appDataDir`: ignored by this adapter; `--app-data-dir` is specific to Antigravity.
- `agent`: ignored by this adapter; no `--agent` flag is added to `kimi` argv.
- `args`: appended after the `acp` subcommand in ACP sessions and after the adapter flags in the one-shot fallback, one argv item per entry, with no shell quoting.
- `permissions`: `auto` (the default) lets the dsh-agents ACP client answer permission requests automatically; `manual` surfaces them in the panel.
- `env` and `cwd`: applied to the CLI process by dsh-agents; `env` entries add to the inherited environment.
- `transport`, `sshHost` and `timeoutMs`: `local` runs on this host, `ssh` runs through dsh-ssh on the named host, and `timeoutMs` cancels an overlong run.

## Security model

ACP permission requests follow the profile `permissions` setting, so a harness profile must be treated as authority to act in its workspace.

- In the default `auto` mode the dsh-agents ACP client answers permission requests automatically: tool use proceeds without confirmation prompts.
- In `manual` mode permission requests are surfaced by dsh-agents instead of being auto-approved.
- The one-shot fallback uses Kimi Code's automatic non-interactive permission mode via `--prompt`.
- An `ssh` profile runs the same protocol or command on the remote host through dsh-ssh with the same permission mode.
- This plugin builds argv and parses output only; it adds no shell, no network route, no credential storage and no settings surface.

## Known limitations

- Requires dsh-agents to be installed and serving the `agentsHarness` service; without it the row mounts idle and the adapter is never registered.
- Kimi Code must already be installed and resolvable through the profile `command` or `PATH`; this package bundles no CLI and installs no runtime dependency.
- Runs the CLI non-interactively: login flows and slash commands are unavailable; permission prompts appear only in `manual` mode over the ACP session.
- Model selection and `reasoningEffort` in ACP sessions travel as ACP session config options rather than argv, and `sessionMode` travels as the ACP session mode; the one-shot fallback passes only `--model <model>` and ignores `reasoningEffort` and `sessionMode`.
- In the one-shot fallback the prompt travels as one `--prompt=<prompt>` argv token, so very large prompts are bounded by the operating system argument limit; dsh-agents caps a harness prompt at 32000 characters.
- The adapter adds no shell quoting; each `args` entry is one argv value and shell syntax is never interpreted.

## License

Apache-2.0.
