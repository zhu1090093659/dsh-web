# Agent Note: CLI harness sub-plugin family for agent squads

Status: implemented

## Problem

DSH sessions could delegate only to in-process subagents, so a team that already runs Claude Code, Codex, Kimi Code or Antigravity CLI agents could not reach them from a squad or from a model. Embedding each CLI inside `dsh-agents` would couple four vendor protocols, their login state and their release cadence to one plugin, and routing a remote CLI through the phone bridge would tie host-side execution to a client protocol. The [dsh-agents README](../../../../packages/dsh-agents/README.md) documents the user-facing contract.

## Decision

CLI harnesses ship as a per-adapter sub-plugin family behind the `agentsHarness` cordis service published by `dsh-agents`. Four host-only cordis bundles — `dsh-agents-claude-code`, `dsh-agents-codex`, `dsh-agents-kimi-code` and `dsh-agents-antigravity` — each register one adapter (`claude-code`, `codex`, `kimi-code`, `antigravity`) and nothing else: no browser half, no settings card, no HTTP route. Installing an adapter is the opt-in, so `dsh-agents` keeps the profile ledger (`$DSH_HOME/dsh-agents/harnesses.json`), the local and `ssh` runners, the version probe, and the subagent and tool registrations.

An enabled harness profile becomes a native DSH subagent provider named `agents-harness:<id>` with `inheritsParentContext: false` and no agent options, preset, output schema or depth limit, plus a model-facing tool named `subagent_` followed by the profile id with `-` replaced by `_`. Runs are one-shot external processes that accept text prompts only, take no follow-up messages, and deliver their result as the runtime's subagent completion notice.

A squad member binds a harness profile through the optional `harness` field on `MemberDefinition`, mutually exclusive with `preset`, `permission`, `model` and `reasoningEffort`. Such a member run starts the CLI directly instead of creating a DSH session: the prompt joins the member brief and `firstMessage` with a blank line, the working directory is the squad's pinned workspace path or the host process cwd, and the run record carries `harness` without a session id. The Lead roster names each harness member's harness, adapter label and callable tool so the Lead delegates through that tool. The phone bridge's `squads.v1` channel mirrors the two optional fields, `Member.harness?` and `Run.harness?`: `Run.sessionId` is optional and present only when `harness` is absent, a run row carrying neither is refused as `squads-unavailable`, and a squad run never carries `harness`.

Remote harness profiles use a second transport on the same profile — `transport: 'ssh'` with one `dsh-ssh` host alias — rather than another execution package. The runner resolves the remote `$HOME`, creates `$HOME/.dsh/dsh-agents/harness-runs/<runId>/` under `umask 077` (0700 directory), uploads `prompt.txt`, `cmd.sh` and `wrapper.sh` from 0600 local temp files through the `dsh-ssh` upload face, launches the wrapper detached with `setsid` when available and `nohup` otherwise, polls status once per second, writes the exit code atomically, reads the last 16 MiB of stdout and 256 KiB of stderr in bounded base64 slices under the transport's 2 MiB per-call cap, deletes the run directory after settlement unless a kill cannot be confirmed or the cancel deadline fires, and cancels the process group with SIGTERM then SIGKILL after 5 s. Device A's DSH runs device B's CLI over SSH; device B needs only SSH and the installed, logged-in CLI.

### Adapter boundary

Adapters build argv and interpret output only; they never spawn a process, store credentials or add a route, and registering an adapter id that is already present is a no-op so standalone and aggregate installs coexist. The profile's `command`, `model`, `args`, `env`, `cwd`, `transport`, `sshHost` and `timeoutMs` are applied by the `dsh-agents` runners, and every adapter appends `--model` when set and the profile `args` verbatim. Each adapter follows its vendor's current headless CLI documentation; only Claude Code was available locally for a real `--version` probe, while Codex, Kimi Code and Antigravity were verified against fixture-tested stdout and stderr envelopes.

## Verification

`packages/dsh-agents` harness specs — `harness-ledger.spec.ts`, `harness-protocol.spec.ts`, `harness-service.spec.ts`, `harness-routes.spec.ts`, `harness-subagent.spec.ts`, `harness-member.spec.ts` and `client-harness.spec.tsx` — cover the profile ledger, draft gates, routes, subagent and tool registration, squad member binding, the model tools and the panel; `pnpm --filter @linxin666/dsh-agents test` passes with those specs included. Each adapter package runs `adapter.spec.ts` and `registration.spec.ts`, and the `dsh-remote-bridge` `squads.spec.ts` covers the optional `harness` fields and the run-row refusals. `node scripts/verify-docs.mjs` and `node scripts/emoji-audit.mjs` run on the documentation change.

## Alternatives considered

Embedding all four CLIs in `dsh-agents` was rejected because it couples four vendor protocols, login state and release cadence to one plugin and makes every CLI ship with the squad package. A per-adapter sub-plugin family lets a deployment install only the CLI it uses and keeps each adapter's parsing rules in its own package.

A built-in ACP (Agent Client Protocol) transport was rejected because the four target CLIs do not share one stable ACP surface: Kimi Code offers an `acp` subcommand while the others expose their own headless command lines or need third-party adapters, and the adapters must target each vendor's real headless CLI; a shared protocol layer would add a dependency on an interface the vendors do not uniformly provide.

Routing the remote transport through `dsh-remote-bridge` was rejected because that package is the phone client protocol surface, not an execution transport. Using `dsh-ssh` reuses the host's configured SSH aliases and requires only SSH plus the CLI on the remote machine, with no extra DSH installation.

Wrapping a harness run in a DSH session was rejected because a session would imply DSH-side history, follow-up turns and model selection that the external CLI does not support. A one-shot subagent provider and a run record without a session id match what actually happens.

## Consequences

Harness runs are one-shot: no follow-up or steer messages, no streaming progress, and the result arrives only when the CLI exits. Output keeps the tail of each stream: 16 MiB stdout, 256 KiB stderr and 4 KiB diagnostics, and a harness prompt is capped at 32000 characters. Every adapter runs its CLI unattended with the vendor's full-permission flag (`claude --dangerously-skip-permissions`, Codex `danger-full-access`, Kimi Code print mode's automatic non-interactive permission, Antigravity `--dangerously-skip-permissions`), and the profile's command, args, env and cwd execute with the host user's privileges (or the SSH account's). `dsh-agents` has no credential store of its own, but `env` values — including any API key placed there — are stored in plaintext in the owner-only harness ledger (0600) and returned to the trusted panel; prompts travel through stdin or argv to the vendor's model. A clean plugin unload cancels every tracked run; after an unclean host crash a detached local or remote CLI process may still be running while the recorded run is marked failed on the next open. A harness member cannot pin a DSH preset, permission, model or reasoning effort, and its cwd falls back to the host process cwd unless the squad pins a workspace. The harness ledger is separate from the squad ledger, so a corrupt harness ledger omits the harness state instead of failing the squad page.

Each adapter must be installed as its own sub-plugin and its CLI binary must be installed and logged in; an enabled profile without its adapter registers no provider and no tool. The `ssh` transport requires `dsh-ssh` mounted and the alias configured there, and remote `cwd` is relative to the remote `$HOME`. Adapter behavior follows current vendor documentation, so a vendor CLI change can require an adapter update.
