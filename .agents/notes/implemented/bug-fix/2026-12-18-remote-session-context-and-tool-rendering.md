# Agent Note: Remote session context and tool rendering

Status: implemented

## Problem

The remote session timeline rendered every durable `user/message` as a user bubble, including injected context such as `<system-reminder>` instruction updates, runtime context, skill catalogs, and compaction checkpoints. Those messages filled the view with raw system text that the native conversation never shows as a human message, and checkpoints duplicated the compaction summary. Tool rows also fell back to raw JSON for `apply_patch` summaries and showed the JSON arguments envelope as the expanded input for `bash` and `apply_patch`.

## Decision

Both the host session parser and the remote projection script classify a `user/message` by its durable `source.kind`: only `user` (or a legacy message without a source) stays a `user` item. Injected context becomes a `context` item carrying the durable context metadata (kind, form, baseline, instruction changes, reference labels, skill name, notice summary) and renders as a collapsed context-injection row whose expanded body is the model-facing text. Compaction checkpoints are represented by the existing compaction summary row instead of a second user item.

The client derives tool summaries from parsed arguments rather than raw JSON: `apply_patch` summaries list the patch file paths (parsed from complete or truncated JSON input), command tools show their command string as the expanded input, code tools show their code, and other tools pretty-print their parsed arguments. Tool summaries still fall back to the tool name for partial or unreadable arguments.

## Alternatives considered

Leaving injected context as user bubbles preserved the raw model-facing text but misrepresented who sent it and made long sessions unreadable; the native conversation already separates these records.

Rendering every context kind with a dedicated producer body would duplicate more of the native chat context presentation than the remote project view owns; a collapsed context row with raw expanded text keeps the durable content available without pretending to be a user message.

Keeping the raw arguments JSON in expanded tool rows was simpler, but it hides the one value a reader looks for in `apply_patch` and shell calls; extracting the patch/command string keeps the existing bounded projection and still works when projection truncates long arguments.

## Consequences

The projected session item wire shape gains `kind: 'context'` and optional context metadata, shared by the local parser, remote projection script, and browser view. Context rows stay collapsed by default and retain their content for inspection. Large `apply_patch` arguments truncated by the projection still expose the file headers parsed from the available prefix. Tests cover context/checkpoint classification in both parsers and the collapsed context row plus clean `apply_patch`/`bash` rendering in the UI.
