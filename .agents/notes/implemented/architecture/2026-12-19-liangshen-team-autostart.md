# Agent Note: LiangShen switches on official Agent Teams collaboration

Status: implemented

## Problem

LiangShen sessions run on a host that already provides the official Agent Teams tools and projection, but the mode never selects Team mode: switching to LiangShen leaves the collaboration row closed, and even when a user turns Team mode on manually, the fail-closed prompt filter drops the official `team:policy` section. The mode neither starts the official collaboration surface nor explains it to the model.

## Decision

Switching a session to the `liangshen` preset enables the host's official Agent Teams collaboration for the root session through the official `agentTeams` service. The host half listens to `agent-preset/selected` and `agent/created`: a root session composed under `liangshen` with no recorded `team/mode` selection records `team/mode` enabled before its first turn, and a preset switch into LiangShen enables it again even after an earlier choice.

When a blank session switches away from LiangShen, the automatic enable is reversed only while the newest `team/mode` event is the one this plugin appended; a user toggle after that, and a recorded off choice on resume, stay untouched. Deployments without an `agentTeams` service skip the switch.

`minimal-prompt` keeps the official `team:policy` section in its fail-closed allowlist and passes empty text through, so an enabled Team mode reaches the model with the official collaboration guidance and a later disabled mode withdraws it through normal admission. Team task tools remain in the paged `team` namespace under `pagedToolPatterns`; the catalog summarizes the namespace and `tool_activate` loads it.

The package README states the user-visible contract and the verification checks. [Agent Teams delegation](2026-12-19-agents-team-delegation.md) owns the roster and delegation contract, and [LiangShen tool rounds](2026-12-17-liangshen-tool-rounds.md) owns the paging rationale.

## Alternatives considered

Setting the host's `defaultEnabled` Team option would turn collaboration on for every preset on the deployment, not only LiangShen sessions. Leaving Team mode to the user while only keeping `team:policy` would still require a manual toggle on every new LiangShen session. Forcing Team mode off whenever a user leaves LiangShen would overwrite a toggle the user made after the automatic switch; tracking ownership by the appended event sequence keeps the automatic reversal to the choice this plugin wrote. Making `team_*` resident while Team mode is on would change the shipped paging surface and its token budget; keeping the tools in the paged `team` namespace adds one activation step and preserves the mode's catalog contract.

## Consequences

A LiangShen root session shows the official collaboration row on before its first turn. A resumed session with a recorded off choice keeps it off. Switching a blank session away restores off when the plugin enabled Team mode and the user did not change it. The official `team:policy` text travels with LiangShen prompts while Team mode is on, adding that bounded section to the system prompt. Deployments without the official Team service behave as before.

## Testing

`packages/dsh-liangshen/tests/team-mode.test.ts` covers preset selection, agent creation, resumed off choices, reversal on switch-away, manual toggles, missing services, subagent children, stale switches, plugin disablement, and activation-time discovery. `tests/minimal-prompt.test.ts` covers keeping and withdrawing `team:policy`. The package test suite, typecheck and lint pass, and the changed test files record no test-standards regressions.
