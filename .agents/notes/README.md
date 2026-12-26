# Agent Notes

English | [中文](README.zh.md)

One kind of design doc lives here. An **Agent Note** records a decision or proposal that affects this repository — the *why* behind a change and *what we gave up*, the parts code and docs cannot carry. This file defines where Agent Notes live, when to write one, the in-file format, and the Software Factory governance baseline for prompt caching, CI self-healing, model tiering, and rule evolution.

## Layout and naming

Every Agent Note has two axes, both encoded in its path — `{lifecycle}/{class}/yyyy-mm-dd-topic-title.md`:

- **Lifecycle** (the top-level folder) is the Agent Note's status, and an Agent Note moves between folders as that status changes:
  - **`proposed/`** — proposals reviewed before implementation; not yet built (or only partly).
  - **`implemented/`** — the decision shipped. The file records what was decided and what was rejected, and is kept current with what actually shipped: when later work moves a file, renames a package, or changes a key or default, the note's facts are updated in the same change — never its decision. See [implemented/AGENTS.md](implemented/AGENTS.md).
  - **`rejected/`** — the proposal was considered and declined; the verdict lives on the `Status:` line. Keep it only while its rationale prevents a plausible mistake; otherwise delete the complete triplet.
- **Class** (the nested folder) is the kind of decision — see [Classification](#classification).

The date in the filename is when the topic was first proposed (per git history). Cross-references between Agent Notes use relative markdown links (`[topic](../../implemented/architecture/2026-01-01-topic.md)`) — never bare prose or numbers — so they stay mechanically checkable and survive moves between folders. The active lifecycle tree is the working inventory: browse its lifecycle/class folders or search the repository; do not maintain a centralized index file. Low-future-value implemented records move to the frozen [`archived/`](archived/AGENTS.md) tree described under [Archiving and deletion](#archiving-and-deletion).

## Classification

Each Agent Note belongs to exactly one class folder from this closed set:

| Class | What it covers |
| --- | --- |
| `feature` | A new user- or model-facing capability. |
| `bug-fix` | Corrects a defect or closes a gap. |
| `simplification` | Removes code, behavior, or surface area without adding a capability. |
| `architecture` | A structural decision about the shipped source — how packages relate, what the runtime vocabulary is. |
| `process` | Tooling, policy, or workflow around the code — gates, scripts, release flow, documentation governance — not runtime behavior. |
| `testing` | Test infrastructure and strategy. |

The `architecture` / `process` line: architecture is about the source we ship; process is the surrounding tooling, documentation, and workflow. `refactor` is deliberately absent — it overlaps `simplification`, whose discriminator "does observable behavior change?" already covers it.

## When to write one, Pre-edit Review, and Owning Note

### Pre-edit Review
Before modifying existing subsystems, plugin protocols, or architectural contracts, search `.agents/notes/implemented/` for the note owning that decision (Owning Note). Review its `Alternatives considered` and `Consequences` to understand past trade-offs and avoid re-introducing rejected designs.

### The Owning Note Rule
Every non-trivial change MUST add or update at least one Agent Note in the same change. A change is non-trivial when it alters behavior, architecture, a contract shared across files or packages, process or tooling, testing strategy, an on-disk, wire, or configuration format, or another decision a maintainer may reasonably revisit. A proposal for substantial future work starts in `proposed/`; an already-made decision starts in `implemented/`.

Updating the Agent Note that already owns the decision satisfies the rule; do not create duplicates. When refactoring or updating code details, update the Owning Note's facts in place to keep it current with shipped reality. Only a purely mechanical or local edit with no change to behavior, contracts, structure, process, or rationale is exempt. An Agent Note is never edited into a different decision: supersede it with a new one and keep both cross-linked unless a full consolidation preserves every unique rationale, alternative, consequence, and required verification while repairing every inbound link. Follow the "One home per fact" rule across documentation.

Every new Agent Note triggers a supersession check: search the active tree for older notes covering the same decision or mechanism before writing.

## The file format

The first three lines of every Agent Note are exactly:

```markdown
# Agent Note: <title>

Status: <status>
```

The `Status:` value takes one of three forms and must agree with the lifecycle folder: `Status: proposed`, `Status: implemented`, or `Status: rejected — <why, in one line>`. The status carries no dates and no parentheticals: the filename holds the first-proposed date and git holds everything else. On a rejected note the rejection reason is the fact readers come for.

### Body skeletons

Every Agent Note opens its body with `## Problem` — the motivation, written to stand without the solution. Recurring sections use these canonical names and nothing else; genuinely bespoke technical sections stay free-form between the required ones.

For `proposed/`: `## Problem`, then `## Proposal`, then `## Context & Efficiency Impact` (evaluating token footprint, schema overhead, and context budget), bespoke sections, then `## Alternatives considered`, `## Acceptance criteria`, `## Risks`. The proposal may speak in the future tense — plans, migration steps, and open questions belong here while the work is unbuilt. Acceptance criteria say what observable state means done; risks cover what could go wrong and what the change knowingly gives up.

For `implemented/`: `## Problem`, then `## Decision`, then bespoke sections, then `## Alternatives considered`, `## Consequences`. The decision describes shipped reality in the present tense. Spec-speak headings — `## Proposal`, `## Plan`, `## Migration plan`, `## Acceptance criteria` — do not appear here; a `## Testing` section stating present-tense fact is fine.

For `rejected/`: the file keeps whatever proposal-time sections it had (including `## Acceptance criteria` or `## Plan`) and freezes; only the header block, the `## Problem` opener, and the alternatives mandate apply.

### Proposal substance requirements

A `proposed/` note that adds or changes plugin runtime behavior, official or family slots, host HTTP or WebSocket routes, settings schemas, remote or team sync, multi-agent orchestration, or cross-boundary data flow must carry the following substance in addition to the heading order above. New notes in that scope include all of it from the start; an existing `proposed/` note adopts it when its `## Proposal` scope is substantively revised (legacy proposals are not mechanically rewritten). Pure-process proposals follow the same placement rules, writing `None (<reason>)` for a section that genuinely does not apply rather than inventing filler. See [proposal substance exemplar](proposed/process/2026-12-26-proposal-principles-reuse-never-do.md) for a complete triplet.

- **One-sentence principle and source/status.** `## Problem` ends with a `**Source and status:**` paragraph naming the prior art (commit and path, or task-card id/link), upstream maturity, and local maturity (`draft / unimplemented`). `## Proposal` opens with a `**One-sentence principle:**` paragraph stating one testable behavioral thesis. Neither goes above `## Problem` or on the `Status:` line, so the three-line header and body opener stay canonical.
- **`## Non-negotiable principles` (bespoke slot).** Placed first in the bespoke slot after `## Context & Efficiency Impact`, each principle is a numbered item stating the rule plus `Boundary / threat model:` naming the adversary or failure assumed and what the boundary cannot stop (for example, an allowlist is not a sandbox). Durable non-negotiables link to their owning rule instead of copying `AGENTS.md` or `docs/` prose.
- **`## Reuse map` (bespoke slot).** Placed after `## Non-negotiable principles`, its table header is exactly `| Concept | Existing piece | Gap |`. Every row names one decision-bearing concept; `Existing piece` names a concrete Cordis service or method (such as `ctx.webServer.register`, `ctx.configForms.get(entryId)`, `ctx.slots.inject`/`register`, `ctx.tools`, `ctx.systemPrompt.section`, `sessions`, `workspaces`, `sessionProjections`) or an official slot with its declaring package, `kind`, `scope`, and key/id rule (family slots from `dsh-web-settings` such as `web-ui.extension` or `web-ui.plugin.item` are labeled family slots, never official host slots), citing `file:line` rather than pasting type blocks. `Gap` states the concrete missing behavior or wiring delta, and a one-sentence conclusion after the table separates what must be built new from what is wiring. Aim for 5–12 decision rows, never vague entries like "existing backend" or "official UI".
- **`## Never do` (bespoke slot).** Placed after `## Reuse map`, it lists only permanent prohibitions justified by an invariant or trust boundary ("never do", 永远不做). Merely deferred work ("not yet", 先不做) belongs in open questions or rollout steps, and rejected options with trade-offs belong in `## Alternatives considered`. A `Never do` item can be revisited only by an explicit superseding Agent Note with cross-links, never by silent edit.
- **P0 acceptance in `## Acceptance criteria`.** State observable behavior and persisted state under an isolated `DSH_HOME` (scratch `/tmp/dsh-verify-<topic>` or `mktemp -d` root, free or OS-assigned `--port`, scratch cwd for helpers, probe PIDs recorded and reaped in-session — never port-only isolation against the user's `DSH_HOME` or running `dsh web`, per [shared DSH_HOME probe isolation](implemented/process/2026-10-02-shared-dsh-home-probe-isolation.md)). Pair positive checks with forbidden-data negative assertions: seed unique canary markers in private drafts, secret fields, non-shared sessions, private paths, or foreign files; prove positive controls and non-empty scans first; then assert zero canary matches across enumerated HTTP/WS egress, browser DOM/slot/store surfaces, model `systemPrompt`/tool/`sessionProjections` payloads, logs/diagnostics/outbound requests, and files outside the owning directory.
- **Lifecycle move.** On `proposed/` to `implemented/`, apply the move rules above by folding durable non-negotiables and permanent negative guarantees into present-tense `## Decision` and verified P0 evidence into `## Consequences`; `## Non-negotiable principles`, `## Reuse map`, `## Never do`, and `## Acceptance criteria` do not survive as headings in `implemented/`.

### Alternatives considered — mandatory

Every Agent Note carries an `## Alternatives considered` section: each genuine alternative and why it lost, one paragraph per alternative. A decision recorded without what it beat invites re-litigation. Alternatives are recorded, never invented: a legacy pre-format note whose alternatives are not reconstructible carries this exact comment in place of the section:

```markdown
<!-- agent-note-format: alternatives-not-recorded (pre-format Agent Note) -->
```

### Moving between lifecycles

Moving a file between lifecycle folders updates the `Status:` line and re-satisfies that folder's skeleton in the same change. `proposed/` to `implemented/` rewrites `## Proposal` into a present-tense `## Decision` and folds acceptance criteria and risks into `## Consequences`. `proposed/` to `rejected/` only adds the reason to the `Status:` line and freezes the file.

### Bilingual counterparts

A `.zh.md` counterpart mirrors its English sibling's structure section-for-section under the [i18n contract](../../docs/i18n.md); the machine-checked header tokens (`# Agent Note: ` and the `Status:` line) stay in English verbatim. Each note ships as the standard three-file pair — `<name>.md`, `<name>.zh.md`, `<name>.i18n.yaml` — with blob hashes recorded in the sidecar via `git hash-object`.

## Archiving and deletion

Archive an implemented Agent Note when the shipped decision is complete and its rationale is unlikely to guide future work; keep it active while its alternatives, ownership boundary, negative guarantee, durable semantics, security rule, or reintroduction condition remains useful. Never archive a proposed note: reject an obsolete proposal instead. Keep a rejected note only while it prevents a plausible mistake; otherwise delete its English, Chinese, and sidecar files together.

The archive is path-encoded as `archived/{class}/yyyy-mm-dd-topic-title.md`; `implemented` is absent because only implemented notes can enter it. An archival change moves the complete triplet, inserts an identical `Archived: YYYY-MM-DD` line immediately below each `Status: implemented` line, re-records the sidecar hashes, and repairs or deletes inbound links — these are the only permitted content changes during archival. Once sealed, archived notes are permanently frozen: never edit, translate, reformat, move, or delete them, and never treat them as authority for current behavior. See [archived/AGENTS.md](archived/AGENTS.md).

## Engineering workflow ownership

[dsh-web-agent-coding](../skills/dsh-web-agent-coding/SKILL.md) owns context use, model selection, failure recovery, and task-specific validation. Agent Notes record the reasoning behind decisions; they do not duplicate the active workflow or grant execution, synchronization, or release authorization.

## The evolution loop

Maintain a continuous self-reinforcing loop from one-off engineering decisions to durable repository assets:

1. **Discover Patterns**: Distill non-trivial architecture or operational decisions made in daily coding into Agent Notes (`proposed` $\rightarrow$ `implemented`).
2. **Solidify as Skills**: When an operation or workflow pattern repeats across tasks (such as release flows or SDK adaptation), codify the best practices into reusable skills under `.agents/skills/<skill-name>/SKILL.md`.
3. **Solidify as Gates**: When rules can be mechanically and deterministically validated, convert them into automated scripts under `scripts/` or pre-push checks, ensuring governance is enforced by the software factory infrastructure.

> Historical unreferenced notes under `implemented/` were pruned from the working tree to reduce tracked bulk; recover any prior record via `git show 627547245:<path>`.
