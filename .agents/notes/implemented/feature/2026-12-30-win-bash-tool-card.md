# Agent Note: win_bash terminal tool card

Status: implemented

## Problem

The host-only `dsh-win-bash` package exposed `win_bash` command execution but no client presentation. DSH Web dispatch is keyed by the wire tool name through `tool.call.toolview`, and its built-in map only claims official shell names such as `bash` and `pwsh`; `presentCall` is not consumed by that renderer. Calls therefore fell back to the generic sparkle row, losing the command title, terminal icon and expandable output that make shell activity legible, even though the tool already carries the command, stdout, stderr and exit code.

## Decision

`packages/dsh-win-bash/src/client/` is a presentation-only browser half declared by `dsh.client`. It registers one keyed `tool.call.toolview` entry for the wire name `win_bash` and binds the existing `win-bash` locale namespace. `WinBashToolView` reads the official phase, lazy/preparing arguments, started arguments and settled text content, then renders the official `DisclosureRow` with `IconTerminalOutlineRegular` and `TerminalBlock`. The collapsed row is titled Run command (or Run command · background for `run_in_background` calls), summarizes the command, and expands to the command, live state, parsed exit code and stdout/stderr. Non-zero exits and settled error results use the error state; background launches keep the terminal's background presentation.

Parsing is deliberately display-only and defensive: preparing arguments may be partial, malformed or absent arguments never throw, and unknown result layouts degrade to plain text. Execution, command preparation, persistent shells, background job registration, payload integrity, session policy and `replacePwsh` remain unchanged in the host half. The client imports official UI primitives because they are in the platform seed table; it does not value-import `@deepseek-ai/dsh-client-ui-tool` or another non-platform package.

The package manifest now exports `./client`, ships `lib/client.js`, declares the locale, renderer, slots and primitives client injections, and adds `react`/`react-dom` peers. The package's zh/en keys are mirrored in the centralized ru dictionary and registered in the i18n audit manifest.

## Alternatives considered

- Relying on the existing `presentCall` metadata or changing the upstream built-in tool map. Rejected: the official client ignores `presentCall` for this renderer and upstream changes are outside this repository; a plugin-owned keyed view works on the supported host line without marking `win_bash` as an official name.
- Leaving the generic fallback row. Rejected: it removes command titles, terminal affordance, exit status and readable output from the most frequent Windows command path and was the defect reported in #2169.
- Reusing the private `BashRow` implementation from `dsh-client-ui-tool`. Rejected: it is not a public export, its package is not in the client platform seed table, and importing it by value would breach the browser bundle purity boundary. The public primitives `DisclosureRow` and `TerminalBlock` provide the shared visual contract.
- Making the browser half participate in execution or background controls. Rejected: the issue is presentation parity, and the host tool's standalone command lifecycle is the security and availability boundary that must not gain a second authority.

## Consequences

- Windows conversations now show a compact Run command row and an expandable terminal card for both foreground and background `win_bash` calls, including commands dispatched through the tool surface that replaced `pwsh`.
- The package gains a client bundle and React peer dependencies, but every client failure is isolated to presentation; executing or rejecting a command remains the host tool's responsibility.
- The `win_bash` card has no job polling or interactive control for background launches: its result text remains available when the call settles, while live job management stays with the existing job tools.

## Testing

- `packages/dsh-win-bash/tests/client-tool-view.spec.tsx` pins keyed registration at wire name `win_bash` with the package locale, running command display and expansion, settled stdout/stderr plus exit code status, background title preservation and untouched wire arguments.
- Existing host suites continue to cover command execution, truncation, persistent shell lifecycle, background jobs, payload integrity, restricted-session refusal and pwsh fallback; the client change does not alter those paths.
