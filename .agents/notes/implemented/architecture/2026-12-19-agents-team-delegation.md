# Agent Note: Team delegation for squad members and CLI harnesses

Status: implemented

## Problem

The deployment's native Agent Teams runtime gives each root session a shared task board and standard subagent, messaging and waiting tools, but `dsh-agents` definitions were visible only to a session this Host had launched as a whole-squad Lead. Turning Team mode on in an ordinary root session gave the main Agent no roster of squad members or harness profiles. The native `subagent` tool also exposes `agent_preset`, `provider`, `model` and `reasoning_effort` only when the deployment configures preset and model selection; the base bundle exposes none of them, so a member preset and pins could not be honoured and the model had to copy the full brief into the prompt. Harness profiles existed only as separate `subagent_<id>` tools with no member brief and no unified target. The [dsh-agents README](../../../../packages/dsh-agents/README.md) documents the user-facing contract.

## Decision

`dsh-agents` contributes one more model-facing tool, `agents_delegate`, and widens the `team:squad` prompt context to every live Team-enabled root session. The official Agent Teams runtime still owns Team mode, the task board, the team policy and membership; this package adds target resolution, roster rendering and the start call only.

- `team:squad` renders for a live root session whose `agentTeams.isEnabled(agent)` is true; a session launched as a whole-squad Lead keeps its run and goal roster, while a child session or a Team-off session gets empty text. The text reads the ledger and harness profiles at assembly time.
- The general roster lists every squad with its members and every enabled harness profile not bound to a member, with exact target strings, runtime pins and 160-character one-line brief summaries. Squad Lead rosters keep full briefs for the native fallback.
- `agents_delegate({ target, prompt, name?, description? })` resolves one target, starts the backend and returns the native delegation activation shape `{ kind: 'activation', name }`. Target resolution accepts a unique member name or id, a qualified `<squad> / <member>` handle (ids when names collide), `harness:<id>` or a unique harness profile name; unknown or ambiguous targets refuse.
- A DSH member starts through the deployment's `spawn` provider with `agentPreset` resolved against the host preset registry, `agentOptions` mapped from the member model pin and reasoning effort, the host `maxDepth`, the member name as label unless `description` overrides it, and a prompt joining the member brief verbatim and the task with a blank line. It is a fresh continuable teammate, so `list_agents`, `send_message` and Team task ownership work on its returned name.
- A harness member or standalone harness profile is validated as enabled with an installed adapter and starts through the existing harness provider with the same tool-context tagging (`parentSessionId`, `callId`, activation tag), so live progress still attaches. It remains an external one-shot run outside `list_agents`, messaging and Team task ownership.
- `agents_delegate` applies no permission pin; a teammate inherits its parent permission, matching the native surface. A member's declared permission still binds standalone member runs only.
- The tool is registered globally like the other squad tools and also works outside Team mode as ordinary delegation; only the roster context is gated by Team mode.

The [CLI harness sub-plugin family](2026-12-19-agents-cli-harness-subplugins.md) still owns harness profiles, providers and live sessions; the [member prompt record](../../../../packages/dsh-agents/docs/member-prompt.md) still owns the member-run brief section.

## Context and tool budget

- The general roster carries a bounded summary per brief because `agents_delegate` reads the full brief from the ledger when it starts the member. The full brief stays in a squad Lead roster only because the native `subagent` fallback has no seam that reads the ledger.
- One fixed tool serves every member and harness target, so adding agents does not grow the tool catalog; the per-profile harness tools remain for direct calls.
- The roster rides the existing `team:squad` context (not a section), so a member preset with a `complete` section cannot drop it and a Team-off session receives no text.

## Alternatives considered

- **Rely on the native `subagent` tool with `agent_preset` and model parameters.** The base bundle's `tool-subagent` row sets neither `allowedAgentPresets` nor `modelSelection`, so the parameters are not offered to the model; even where a deployment enables them the model must copy the brief and every pin, and a missing parameter cannot be reported reliably. Rejected.
- **Register one model tool per squad member or per squad.** Every added member would grow the tool catalog and its schemas on every request, and duplicate member names would collide. A single target-based tool costs one schema; harness profiles keep their existing per-profile tools. Rejected.
- **Re-implement the Team service, task board or member roster inside `dsh-agents`.** The official runtime owns Team mode, membership, task ownership and the board; the earlier forked runtime was removed for that reason. Adding a second board would split authority. Rejected.
- **Make a harness profile a continuable Team member.** The native `SubagentProvider` requires a local Agent session for continuable children; an external CLI run is one-shot by contract. A local proxy session would spend an extra model turn to relay the CLI. Rejected.
- **Enable Team mode automatically on every root session.** That would change the user's session mode without a request; only a whole-squad Lead keeps its existing automatic switch. Rejected.

## Consequences

- With Team mode on, the main Agent sees every callable squad member and harness profile and starts any of them with one tool. DSH members become real continuable Team members; harness targets return a result but stay outside `list_agents`, messaging and Team task ownership.
- Base deployments without preset or model selection in `tool-subagent` can now delegate squad members with their preset, model pin and brief applied by the Host.
- DSH delegation depends on the in-process provider named `spawn`; a deployment that renamed or omitted it refuses with `session-create-failed` before any child starts.
- Each Team-enabled root pays for a bounded roster context; the full brief is read only when `agents_delegate` starts a member. A model that never calls the tool sees only the summary, which the roster states.
- A started teammate inherits the parent permission; no permission pin is applied to it.
- Harness progress keeps the existing tool-context tagging, so the live tool card and Session panel activity still attach after delegation.

## Testing

- `packages/dsh-agents/tests/team-delegate.spec.ts` covers target resolution, ambiguity, brief summaries, the general roster, local and harness starts, capability and pin refusals, and prompt caps.
- `packages/dsh-agents/tests/agent-tools.spec.ts` covers the eleventh tool's output shape and calling-agent refusal; `tests/apply-inject.spec.ts` covers Team-mode gating for a root, a child and Team-off; `tests/harness-member.spec.ts` covers the service roster with bound and standalone harnesses; `tests/tool-gate.spec.ts` covers registration withdrawal.
- Commands: `pnpm --filter ./packages/dsh-agents typecheck` and `pnpm --filter ./packages/dsh-agents test`.
