# Agent Note: Zero-loss Table A dead export and locale key removal

Status: implemented

## Problem

The SSH codebase contained a small set of exported symbols and one locale key with zero production callers (only definitions and direct test references), verified by whole-repository exact-word search and AST checks. Keeping unused exported wrappers and a duplicate client state field check forced tests to import non-contract helpers rather than production entry points and added maintenance surface for zero behavior.

## Decision

Six items were removed without changing runtime behavior or contracts: (1) `controller.ts` private/client method `localMirrorIdForRemote` (no interface member, zero call sites); (2) locale key `projects.sessionOps.archivedBadge` removed from `dsh-ssh` zh/en `locales.ts` and `dsh-i18n` `src/client/ru/ssh.ts` (`i18n:check` keeps zh/en/ru key sets equal); (3) `sshLedgerPayloadBytes` wrapper removed from `task-board-ssh` `src/core/ledger.ts` and, after `trimSshLedgerPayload` stopped using the private `jsonBytes` helper, that now-orphaned private helper was removed too, with tests inlining `new TextEncoder().encode(JSON.stringify(...)).length` directly; (4) `isSshTargeted` removed from `client/ssh/model.ts` while `client-model.spec.ts` keeps the `view.target` undefined assertion that already covers the same condition; (5) `DEFAULT_SSH_SETTINGS` constant removed from `src/host/settings.ts` with test support building defaults via `parseSshSettings({})` (verified `deepStrictEqual` to the old constant); (6) `shellWriteFiles` removed from `src/core/shell.ts` with its test inlining `entries.map(entry => shellWriteFile(...)).join(' && ')`.

No dynamic lookup strings reference any removed symbol (`css['diff_' + kind]` and dynamic locale prefixes were excluded and preserved). Product-level cuts (C3 legacy bespoke fallback view, side chat, legacy tools) were deliberately NOT taken.

## Testing

Full `dsh-task-board-ssh` vitest suite passes, targeted `dsh-ssh` locale and remote-projects UI suites pass (`remote-projects-ui.spec.tsx` keeps diff span class assertions from Batch 1), `oxlint --deny-warnings` passes on every touched file, `test-standards` shows no file gaining violations, `pnpm i18n:check` passes with 2205 zh / 2205 ru keys, and `pnpm typecheck` / `pnpm test` pass at integration.

## Alternatives considered

Removing the Table A secondary candidates (`expandHome` duplicates inside string templates and `sendSteerPrompt`/`startPromptTurn` residual overlap) was skipped to avoid touching remote script templates or controller paths overlapping with larger parser single-sourcing.

Deleting dynamic-prefix locale keys flagged by naive scanners (such as `task-board-ssh` `detail.agent.${kind}` or `run.${phase}`) was rejected: those are referenced by string concatenation and must stay.

## Consequences

Net tracked line reduction across `dsh-ssh` and `dsh-task-board-ssh` for Table A is 37 lines (`src` -34, `tests` -3 — 4 lines more than the original 33-line estimate because `jsonBytes` became unreferenced after the `trimSshLedgerPayload` optimization), plus 1 removed ru key line in `dsh-i18n`. Test assertions for the underlying behaviors remain intact. Runtime behavior and public contracts are unchanged. Related size and benchmark context is recorded in [SSH plugin benchmark baseline](../testing/2026-12-18-ssh-plugin-benchmark-baseline.md).
