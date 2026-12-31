# Agent Note: Align ruleset docs, satellite skills and global skills with live facts

Status: implemented

## Problem

After the four-skill consolidation in [repository skills consolidation](2026-12-31-repository-skills-consolidation.md), a remaining out-of-repo drift list surfaced several contradictions that could mislead reviewers, release operators and SDK upgrades. First, [PR_TRIAGE.md](../../../../PR_TRIAGE.md) and [CONTRIBUTING.md](../../../../CONTRIBUTING.md) claimed required manual approval was 0 and that any write-access collaborator could merge PRs or push satellite `main` directly without review; read-only `gh api` ruleset queries showed this was false for non-bypass accounts. Global `pr-maintenance` had partly kept the 1-approval fact but mixed it with wrong role-based push exemptions, a nonexistent renderer auto-close route in `auto-assign-pr-reviewers`, a claim that dsh-web only accepted preset content PRs, and stale instructions to commit `market/dist` while claiming `deploy-market.yml` did not rebuild it. Satellite developer skills in `dsh-skins` and `dsh-pet` and `CONTRIBUTING.md` release/build sections in `dsh-skins`, `dsh-pet` and `dsh-presets` also repeated stale `market/dist` commit rules, git-tracked `lib/` claims, independent satellite version lines, write-role push rules and (for pets) wrong asset directory ownership. Finally, global `dsh-sdk-upgrade` mixed nonexistent `dsh-web` paths (`desktop/runtime/host/package.json`, `skin-center:check`, `community:check`, `test:desktop`) and a `main` base into `dsh-web` instructions, and needed a clearer mission focus.

## Decision

Repository instructions, satellite contributor guidance and machine-local global skills now use live API/script evidence as authority and one owner per fact:

- Main repo [PR_TRIAGE.md](../../../../PR_TRIAGE.md) and [CONTRIBUTING.md](../../../../CONTRIBUTING.md) state the live `integration-branch-policy` ruleset for `dev`/`main`: 4 required status checks (`CI checks`, `plugin-mount`, `Validate PR contribution evidence`, `guard-agent-notes`), `strict_required_status_checks_policy: false`, `pull_request` with `required_approving_review_count: 1`, non-fast-forward and deletion protection, and named `User` `bypass_actors` (`zhu1090093659`, `Aa728848`) rather than all write collaborators. They also document the real `defaultRoute` fallback and `opened`-and-route-matched comment behavior of `auto-assign-pr-reviewers.yml`, plus named `bypass_actors` for satellite `main`.
- Satellite contributor skills/docs are updated in their owning repositories and pushed before main gitlinks move: `dsh-skins` (`dsh-skin-developer`, `AGENTS.md`, `CONTRIBUTING.md`), `dsh-pet` (`dsh-pet-developer`, `CONTRIBUTING.md`) and `dsh-presets` (`CONTRIBUTING.md`) state that `lib/` is git-ignored (tracked hook registry is `src/reviewed-hooks.generated.ts` via `pnpm skin-hooks:write` / `skin-hooks:check`), `market/dist/` is git-ignored and rebuilt by `deploy-market.yml`, local `market:check` needs `market/shell` built on a fresh tree and rejects `--local` off-pin caches, family satellite releases align exact `X.Y.Z` before dsh-web with mandatory `docs/release-notes/vX.Y.Z.md`, and push rights follow named ruleset `bypass_actors`. Pet `assets/<id>/` ownership is corrected: all Workshop pet assets live there (market build input), while `package.json` `files` selects only npm-bundled defaults. Skin `preview.html` is retained because `market-build` still emits it. Each satellite change adds its single-file `.md` Agent Note per its `.agents/notes/README.md`.
- Main gitlinks for `satellites/dsh-skins`, `satellites/dsh-pet` and `satellites/dsh-presets` point to those pushed remote commits; `satellites/dsh-community-plugins` keeps its already-pushed `f63163a...` pin.
- Machine-local `~/.agents/skills/pr-maintenance` (`SKILL.md`, `pr-review-common.md`) replaces `market/dist` commit instructions with gitlink-only commits plus local `deps:install` / `market/shell` build / `market:fetch` / `market:build` / `market:check` verification, distinguishes `auto-assign-pr-reviewers.yml` from `reject-non-content-pr.yml` / `reject-docs-pr.yml` and current `ACCEPT_EXTERNAL_PRS: 'true'` behavior, reads ruleset `bypass_actors` live instead of equating `write` with bypass, and stops treating `dsh-presets` as lacking `.agents/notes` or requiring triplets in satellites. Content gates and user-defined PR scope rules in `pr-maintenance` remain intact.
- Machine-local `~/.agents/skills/dsh-sdk-upgrade` (`SKILL.md` and `scripts/profile-cohort-check.sh`) is scoped explicitly to our two DSH projects, `dsh-web` and `dsh-trading`, with three explicit goals: bump versions, adapt upstream new features/optimizations/fixes/breaking changes, and fully leverage native DSH capabilities over local replicas or workarounds. It uses each repo's real branches (`origin/dev` vs `origin/main`), lockfile helpers (`install-deps.mjs` only in `dsh-web`), host-floor files, script names (no `typecheck` script in `dsh-trading`, `gates:all` verified), `dsh-trading` independent `~/.dsh-trading` home and `trading-web` profile refresh via `scripts/refresh-profile.sh`, `dsh-trading` `ui-component-check.mjs`/`ui:check` headless Chrome lanes, existing `upstream-upgrade-checklist.md` and `dsh-seam-inventory.md` assets, and trading safety invariants (insert-only patches, `base` approval gate, dry-run default). Profile stop/install/restart steps carry a hard user-authorization gate. `profile-cohort-check.sh` keeps its read-only detection logic and gains accurate script-name help, `DSH_HOME` guidance and an overridable `DSH_CHECK_PATH` for auth fence probes.

## Testing

All checks below actually ran on 2026-12-31 before committing and exited 0.

```sh
# dsh-skins (before commit, plus verified remote CI after push)
pnpm install --frozen-lockfile --ignore-scripts
pnpm skin-hooks:write
git diff --exit-code -- src/reviewed-hooks.generated.ts
pnpm build && pnpm skin-hooks:check && pnpm skin-center:check
node --test scripts/*.test.mjs
pnpm typecheck && pnpm test

# dsh-pet
node --test scripts/dsh-pet-migrate-v2.test.mjs scripts/dsh-pet.test.mjs
pnpm typecheck && pnpm test && pnpm build

# dsh-presets
pnpm preset:check
node --test scripts/preset-catalog.test.mjs
pnpm typecheck && pnpm test && pnpm build

# dsh-web (with new gitlinks staged)
pnpm docs:check
pnpm emoji:check
pnpm test:scripts
pnpm market:fetch && pnpm market:build && pnpm market:check
```

In `dsh-skins`, script tests (51 pass) and vitest (79 files, 877 tests pass) passed and `skin-hooks:write` produced zero diff on the tracked registry. In `dsh-pet`, script tests (22 pass) and vitest (69 files, 812 tests pass) passed. In `dsh-presets`, `preset:check` (33 presets), script tests (9 pass) and vitest (66 tests pass) passed. Frontmatter, relative-link, emoji and single-file note header/section checks reported 0 problems across the 9 changed satellite Markdown files and later across global skill files (`checkSkillMetadata` applied to global SKILL.md files as well).

Pushed satellite commits were verified with matching `git rev-parse HEAD`, `origin/main` tracking ref and `git ls-remote`: `dsh-skins` `f81fd2ed77ea3b8a057029501c79184a94e103d2` (remote CI success, run `52885139931`), `dsh-pet` `8d0e22f0791a2af51a5ed34f1dace46454a82a99` (remote CI success, run `52885149039`), and `dsh-presets` `9064815ca68eb21d70e8fb1e1b08b4f52521f484` (remote CI success, run `52885157280`). With main gitlinks staged, `pnpm docs:check`, `pnpm emoji:check`, `git diff --check`, `pnpm test:scripts` (647 tests: 646 pass, 1 skip, 0 fail), `market:fetch` (unpacked new pins `f81fd2ed7`, `8d0e22f07`, `9064815ca`), `market:build` and `market:check` all passed (`dist up to date`, 6333 files; `git ls-files market/dist` = 0; `git submodule status` shows no `+` or `-` prefix).

In `~/.agents` (no git remote configured), `bash -n` on `profile-cohort-check.sh` and read-only runs without `DSH_CHECK_PORT` passed: `web` profile under default `~/.dsh` exited 0 (`OK: 无 FAIL`, 2 pre-existing same-version WARN copies on `cosmokit` and `dsh-typert-protocol` — left untouched), and `DSH_HOME=$HOME/.dsh-trading` `trading-web` exited 0 (`OK: 无 FAIL`, checked packages OK as host symlinks). Static frontmatter/link/emoji and stale-phrase scans passed; commit `0c2519c4e69dc472fd098b39b86d6dd6a4cd37d5` recorded exactly the 4 global files. Ruleset parameters and bypass logins were read live via `gh api` (`integration-branch-policy` `strict_required_status_checks_policy: false`, user ids `46916148` = `zhu1090093659`, `62409520` = `Aa728848`).

## Alternatives considered

**Keep `PR_TRIAGE.md` / `CONTRIBUTING.md` saying 0 approvals because repo docs win over API.** Rejected because GitHub enforces rulesets on the platform, not Markdown prose: non-bypass PRs actually face `required_approving_review_count: 1` and bypass actors are named users. Teaching agents to believe docs over the live platform causes merge attempts that fail or rely on accidental admin bypass. The docs are aligned to live platform truth and carry the exact query to re-check drift.

**Change global `pr-maintenance` approval numbers to 0 to match the old `PR_TRIAGE.md`.** Rejected by the same API evidence — `pr-review-common.md` had the 1-approval requirement right and the main repo docs were the stale side. Only its role-based bypass wording and `pr-review-routes.json` assumptions needed correction.

**Broaden `dsh-sdk-upgrade` into a generic multi-repo runner covering satellites and arbitrary plugin repos.** Rejected per the explicit user clarification that this skill upgrades SDK for our two DSH projects (`dsh-web` and `dsh-trading`) to adapt features/optimizations/fixes and leverage native DSH capabilities. Satellite compatibility remains a boundary audit item for `dsh-web` external rows; satellite source adaptation belongs to explicit satellite-scoped work.

**Rewrite historical satellite intake-round notes that mention committing `market/dist` or per-round next steps.** Rejected as out-of-scope historical bulk edits: those notes record specific past rounds (including future-then next-step bullets from their date) and current workflow is owned by `AGENTS.md`, `CONTRIBUTING.md`, skills and the newly added Owning Notes. Editing them would churn multiple repositories without clarifying any active contract.

## Consequences

Agents reviewing PRs, pushing `dev` or updating pins now see a consistent picture across `PR_TRIAGE.md`, `CONTRIBUTING.md`, [satellite main push policy](2026-10-04-satellite-main-branch-push-policy.md), `pr-maintenance` and `dsh-web-release`: named bypass users are distinct from write-role collaborators, main-repo non-bypass PRs need 1 approval plus 4 checks, and satellite non-bypass PRs need their repo's required check with 0 required approvals.

Satellite contributor docs no longer instruct committing `lib/` or `market/dist`, no longer conflict on pet `assets/` ownership and release version lines, and align with their own CI and rulesets. Main-repo market outputs remained byte-consistent (`6333 files` up to date; 68 skins, 12 pets, 314 plugins, 33 presets unchanged) across the three new gitlinks because these satellite commits touch docs, skills and notes outside `skins/`, `assets/` and `presets/`.

Machine-local `~/.agents` is a local git repository with no configured remote and manual cross-machine sync (per `~/.agents/harness/devices.md`); commit `0c2519c` therefore exists on this machine (`local1`) only, and Mac's `~/.agents` was not modified (the three-meta-skill sync script does not cover `pr-maintenance` or `dsh-sdk-upgrade`). Profile cohort WARN items observed on the live `web` profile were reported, not repaired, because no profile mutation was requested. In the main repo (`dsh-web`), this change is committed locally on `dev` and is not pushed to `origin/dev` without explicit push authorization.
