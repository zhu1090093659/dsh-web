# Agent Note: LiangShen composer prediction and prompt enhancement

Status: implemented

## Problem

The LiangShen workflow work changed planning and delegation but did not add any capability to the composer. Users still received no next-instruction suggestion after an answer, and an incomplete prompt had no safe enhancement path. The missing capabilities must not auto-send a prediction, overwrite newer typing, expose model credentials to the browser, or change sessions composed from another preset.

## Decision

The existing `dsh-liangshen` package owns the capability and its settings card. `autoPlanEntry` and `planApprovalGate` default to `true`; `promptPrediction` and `promptEnhancement` default to `false`; `predictionCandidates` defaults to `3` and accepts integers from 1 to 3. The Host exposes resolved volatile settings through `liangshenWorkflow.get()`. The local auto-router reads `autoPlanEntry` only for LiangShen, while `planApprovalGate` reaches the existing dispatch guard through preset re-declaration. Disabling the latter leaves delegated-caller and active-child guards intact.

Prediction starts only on a running-to-settled transition with an empty, plain, editable draft. The client deduplicates requests per turn, captures `draftRev`, aborts on state changes, and rejects stale responses. Adopting a candidate uses the public revision-guarded `inputActions.insertText` path and never calls submit. Mouse adoption, `Alt+Up` / `Alt+Down`, `Alt+Enter`, and `Esc` share the same controller; IME composition and open menus are left alone.

Enhancement is an explicit action for a non-empty plain draft without reference occurrences. The Host returns a complete rewrite instructed to preserve intent, language, constraints, and identifiers. The client shows original and enhanced text without modifying the draft. Apply rechecks session, preset, text, revision, and phase before calling public `inputActions.setDraft`; it never submits. A response that arrives after an edit is stale and cannot replace the new draft.

Both Host routes require web authentication and use `ctx.llm.prepareCall` with the session's existing provider and model. The Host refuses sessions whose durable `header.agentPreset` is not `liangshen`; the client independently checks the official `useProjection('agentPreset')` value, with `projectionValues.agentPreset` as a fallback, and fails closed. Enhancement reads the live Agent's `model.current()` before falling back to `requestHeader`, so it also works in a blank session before its first request. Prediction also requires a settled turn in its bounded recent-event window. Request bodies, transcript context, output size, candidate count, concurrency, and timeouts are bounded. Browser code receives neither provider credentials nor a separate model endpoint.

User-facing copy belongs to the package's zh/en locale table and the centralized `dsh-i18n` ru mirror. Composer controls use the official slot and InputActions contracts rather than reading or mutating private Lexical state.

## Testing

Focused tests cover the running-to-settled trigger, empty-draft and permission guards, per-turn deduplication, candidate adoption without submit, keyboard and IME behavior, stale-response and draft-revision fencing, non-LiangShen refusal on both Host and client, authenticated routes, bounded model context, and disposal. Enhancement tests cover preview-only responses, unchanged-revision Apply, stale drafts, reference occurrences, and aborts. The package suite passes 605 tests, and the full repository typecheck, lint, build, test, test-standards, documentation, i18n, emoji, runtime-dependency, and aggregate gates pass. An isolated real DSH Web GUI verified that running turns show no prediction, a settled turn returns three model-generated candidates, adoption fills only the draft, enhancement previews and applies without sending, the five settings render and persist, and a Standard session emits neither composer request nor controls. The probe host, browser tab, credentials copy, and scratch home were removed after verification.

## Alternatives considered

Creating a separate workflow plugin was rejected because it would split one preset's settings and lifecycle across packages and duplicate the existing LiangShen integration seam. The capabilities live in `dsh-liangshen` and reuse the official Host LLM, WebRoute, slot, and InputActions services.

Generating suggestions while the assistant is still running or continuously completing a half-written draft was rejected. Running previews would race the answer and distract from the active turn; fragment completion would make adoption and stale fencing ambiguous. The trigger is therefore the settled turn with an empty draft, and each suggestion is a complete instruction.

Automatically sending a prediction or replacing a draft as soon as enhancement returns was rejected. Both paths require an explicit user action, and enhancement additionally requires an unchanged text and revision check at Apply time.

Reading the private Lexical editor to simplify replacement was rejected. Private nodes would couple the plugin to shell internals and risk losing chips or quotes. The public slot owner values and revision-guarded InputActions are the only editor boundary.

## Consequences

Prediction and enhancement incur model cost only when their opt-in features are used. Suggestion and rewrite quality remains model-dependent; an empty or refused result leaves the composer unchanged. Missing WebServer, session, preset, or LLM services disable the capability rather than falling back to browser-held credentials. A `planApprovalGate` change reaches subsequently composed sessions, whereas the auto-router and composer switches are read live. Other presets retain their prior behavior.