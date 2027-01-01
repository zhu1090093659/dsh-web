---
name: dsh-web-web-qa
description: Use to validate dsh-web browser client UI and GUI-facing plugin behavior in the real DeepSeek Harness Web GUI, including build/link readiness, isolated scratch probes, responsive and interaction checks, and screenshot evidence.
whenToUse: A dsh-web change affects browser-rendered UI, client-side behavior, styles, settings cards, slots, or GUI-facing plugin integration and needs verification in the Web GUI.
user-invocable: true
disable-model-invocation: false
---

# Validating dsh-web in the Web GUI

Use the real DSH Web GUI loading the bundle under test. This skill proves client-facing behavior; it does not replace unit tests, host tests, or repository gates. Runtime service protection rules belong to [docs/git-and-runtime-ops.md](../../../docs/git-and-runtime-ops.md); screenshot/CDP hygiene follows the session's browser tooling (load the global `ui-screenshot-verify` skill too when available).

## Prepare the runtime that actually loads your build

1. Build the affected package (`pnpm --filter <package-name> build`, or `pnpm build` for cross-package/shared changes) and run its focused tests. Run `pnpm runtime-deps:check` after `pnpm build` when runtime imports or manifests changed. For ongoing browser-bundle edits, `pnpm dev:watch` watch-builds client bundles (`scripts/dev-watch.mjs`); still refresh the page and verify the loaded bundle is the new one rather than assuming a hot update landed.
2. Never substitute a standalone Vite app for the DSH shell: it lacks host boot data and module-loader registration.
3. Match the linking method to the target home — `link-profile.mjs` and `DSH_HOME` are not interchangeable:
   - **User's real profile / running GUI**: `node scripts/link-profile.mjs` writes to `$HOME/.dsh/profiles/node_modules/@linxin666` (`scripts/link-profile.mjs` reads `HOME`, **not** `DSH_HOME`), and repoints the aggregate's own external satellite links to local checkouts when they are runnable. Preview with `--dry-run` first. Satellite checkouts are linked only after running `pnpm install` and `pnpm build` inside that satellite (a bare `lib/` directory is not enough; dependencies such as `jpeg-js` or `clsx` must resolve). Disclose any persistent link changes you make in the user's profile, and do not leave temporary test links behind when the user asked only for a throwaway check.
   - **Isolated scratch probe host**: give the host its own `DSH_HOME=/tmp/dsh-verify-<topic>` and install/link into a profile *inside that scratch home* (for example `DSH_HOME=/tmp/dsh-verify-<topic> dsh plugin --profile web add link:<absolute-package-dir>`, or pack and install tarballs as `scripts/e2e-mount.sh` does). Never run bare `link-profile.mjs` expecting `DSH_HOME` to redirect it — it would modify the user's real `~/.dsh`.
4. Distinguish reload from restart. Browser bundle updates can often be checked after rebuilding and refreshing the page. Changes to host entry points, `cordis.patch.yml` rows, loader ids, or bundle installation need a host/profile restart. Never restart or kill the user's running `dsh web` (for example on port `8099`) or take over its port; verify restart-required changes on a separate scratch host, and report 「需要用户重启 DSH 服务后生效」 for the user's instance.
5. Probe hygiene (authoritative detail in [docs/git-and-runtime-ops.md](../../../docs/git-and-runtime-ops.md) and the [probe isolation note](../../notes/implemented/process/2026-10-02-shared-dsh-home-probe-isolation.md)):
   - A different `--port` on the user's `DSH_HOME` is **not** isolation (the task-board ledger is single-writer per home). Use a scratch `DSH_HOME` and a free or OS-assigned port (`--port 0` where supported, parsing the printed URL).
   - Run any helper that writes to its current directory (archive/`asar` extraction, etc.) inside `cd "$(mktemp -d)"`, never in the checkout root, and use absolute paths for deletes so a helper cannot overwrite or remove the repository `package.json`.
   - Use the full URL printed by the probe host, including its `?token=...` query when authentication is enabled. Never commit tokenized URLs or write tokens into PR text or external messages.

## Drive the browser

- **Session browser tools first**: use the session's `browser_*` tools (`browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_screenshot`, `browser_console`, `browser_network`, tabs). In DSH builds where `browser` is a paged namespace not yet on the wire, call `tool_activate({ namespace: "browser" })` before calling `browser_*` tools from `run_code`.
- Re-run `browser_snapshot` after navigation or meaningful re-render before acting on an element `ref`; refs belong to the snapshot that produced them. Prefer DOM role/name/text and console/network reads (`browser_console`, `browser_network`) for state assertions; reserve screenshots for layout, visual tokens, and appearance. Close tabs/task spaces you created when done, leaving the user's own tabs and state as found.
- **Committed mount smoke lane vs interactive QA**: `pnpm test:mount` (`scripts/e2e-mount.sh`, `playwright.config.ts`, `tests/e2e/mount.e2e.ts`) packs/installs in its own scratch `DSH_HOME`, boots a real host, and runs headless Playwright mount assertions. It is the reproducible aggregate smoke gate, not a substitute for exercising the specific changed workflow. Use ad-hoc Playwright scripts only when session browser tools are unavailable or scripted repetition is required, and state in evidence which driver produced the result.

## Exercise and capture

- Walk the real application route a user reaches, not just an isolated component mount. Cover the changed flow plus applicable empty, loading, error, disabled, and persisted states, keyboard/focus behavior where relevant, and confirmation/cleanup paths for destructive or security-sensitive actions.
- Check both desktop and a narrow mobile viewport when the surface is responsive: text fits without clipping, controls stay reachable, no overlap, and no blank panel.
- Check console errors and failed network requests (including `status: 0` failures after navigation — note console/network buffers reset on document navigation, so read them after the actions under test).
- Visual changes require real screenshots reviewed by reading the images (multimodal inspection — a tool returning success is not visual proof). For regression-risk layout/style changes, capture Before and After in the same scenario, viewport, and theme (if no reliable Before is possible, capture After and state why). Batch screenshots and review them together rather than alternating single screenshot/read steps. Never take fullscreen desktop screenshots. Redact tokens, local private paths, and account secrets before saving any screenshot into the repository.

## Stop what you started and report

- Every host process, watcher (`pnpm dev:watch`), and helper you started must be stopped before reporting completion. Launch background work as managed background jobs or keep its process handle/pid and terminate it in the same session. Prefer `ChildProcess` handles; never signal a PID that might belong to the user's host or an unrelated process (Windows PID rules in [docs/development.md](../../../docs/development.md)).
- If a service reports a ledger lock held by another pid (for example `task-board ledger is already owned by process <pid>`), inspect that pid and its siblings first, terminate only processes attributable to your probe (one kill can free the lock for a sibling probe to grab next), and never signal the user's host. Remove scratch `DSH_HOME`/`mktemp` directories only after verifying their resolved paths belong to this probe.
- Report: exact GUI URL (redact token in committed artifacts) and profile/`DSH_HOME` used, build and link/reload path, driver used (session browser tools / `test:mount` / fallback Playwright), interactions exercised, console/network observations, screenshot paths and what they showed, probe PIDs reaped and temp directories removed, and any state requiring user restart or manual verification.
