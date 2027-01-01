# dsh-web-settings · Web GUI Settings Enhancement & Appearance Preferences for DeepSeek Harness (DSH)

English | [中文](README.zh.md)

<p align="center">
  <img src="https://img.shields.io/npm/v/@linxin666/dsh-client-ui-web-ui-settings?style=flat-square" alt="Version">
  &nbsp;
  <img src="https://img.shields.io/badge/DSH-%3E%3D0.4.1--alpha.2-4c6ef5?style=flat-square&amp;labelColor=454a54" alt="DSH">
  &nbsp;
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="License">
</p>

<p align="center">
  <strong>Unified Settings Enhancement & Plugin Preferences for DeepSeek Harness (DSH)</strong><br>
  <em>Unified Settings Section · Native ConfigForms Binding · Web Extensions Tabs · UI Appearance & Preferences</em>
</p>

A settings enhancement plugin for DeepSeek Harness (DSH) Web GUI and official desktop client: registers the Web Extensions section in Settings to group extension management pages, enable toggles and configuration forms across the plugin family.

## What it is

- **One Web Extensions section**: the stable first-level `web-ui-plugins` entry hosts Web Plugins, Skins, Pet, Workshop and Usage as secondary TABs. The Web Plugins TAB holds the remaining dsh web UI family cards (task-board, liangshen, agents, browser-view and others); each card expands independently to show its enable switch and configuration form.
- **Standalone fallback**: Skin Center, Desktop Pet, Workshop and Usage keep their original first-level settings entries when this parent package is absent. The official Plugins section ships the official installer beside the plugin-manager tab provided by `dsh-plugin-manager`.
- **The group is optional for the family plugins**: this package declares the `web-ui.plugin.item` list seat the family cards register into. A family plugin registers into that seat while this package is loaded, and into the official keyed `plugins.bundle.config` seat of the plugin manager page when it is not (keyed by the bundle's package name), so a profile that installs a family plugin without this group still reaches every card.
- **Native settings binding**: the `webUiSettings` service exposes `bind({ namespace, decode? })` backed by the host's shared `ctx.configForms` service. Binding resolves the profile entry that owns the namespace from the native `configForms.describe()` mirror and delegates to `configForms.get(entryId)`, including rows whose Config nests the namespace as a sub-section; the shared mirror and native forms handle invalidation and reconnect refreshes.

## Install

### From npm (recommended)

```sh
dsh plugin --profile web add @linxin666/dsh-client-ui-web-ui-settings@latest
```

### From the repository (development)

```sh
git clone https://github.com/zhu1090093659/dsh-web.git
cd dsh-web
pnpm run deps:install && pnpm build
dsh plugin --profile web add link:$(pwd)/packages/dsh-web-settings
```

Restart `dsh web` for the section to appear in the settings page.

## Config

This package exposes no plugin configuration schema. Family cards read and write settings entirely through the host native configuration forms and authenticated settings Remote surface; the host half of this package only provides the bundle row that mounts the browser settings group.

Family namespaces resolve against the namespaces served by `ctx.configForms.describe()`: an exact profile entry id match wins, followed by conventional family row ids (aggregate `web-ui-*` and standalone `ui-*` or bare row ids), then a nested sub-section key declared in a served row's Config value. The namespace's profile entry id must be served by a live, ready plugin row in the profile roster.

The returned form implements the native `ConfigForm` contract (`getSnapshot`, `subscribe`, `set`, `unset`, `mutate`) with optional caller-side `decode` narrowing that retains the last accepted value when a section is refused. Batch callers also receive `mutateBatch(fields, expectedRevision?)`, which sends one atomic `ctx.remote.settings.mutate` call with a revision fence, folds the redacted answer into the shared mirror through `acceptView`, and reports per-field landed flags from the read-back user layer and secret-set markers without exposing secret values.

## Security model

- The package registers no HTTP routes on host or client and adds no anonymous endpoint; its host half only provides the bundle row that mounts the browser settings group.
- All settings reads come from the host settings domain's shared describe mirror (`ctx.configForms`), which reads through the authenticated `settings` Remote namespace under host-side secret redaction.
- All writes go through native `ConfigForm` mutations or the authenticated `ctx.remote.settings.mutate` Remote API, so host schema validation, cross-field validation, and revision-fence conflict checks always run on the Host.
- Credentials and schema-declared secrets stay redacted on every read path; batch landed checks read only the redacted user layer and boolean secret-set markers, never secret values.

## Troubleshooting

### "Failed to load plugins ... keyed slot `settings.plugin.item` requires options.key" (DSH 0.1.0-rc.6+)

Plugin versions up to 0.1.17 registered the group card in the keyed `settings.plugin.item` slot with an `id` instead of the required `key`. DSH 0.1.0-rc.6 and later reject such entries while the loader entry applies, so the web GUI fails to boot with "Failed to load plugins".

The registration moved to the first-level `settings.section` slot (a list slot addressed by `id`) in 0.1.18 and ships in 0.2.0; the code on `main` is compatible with rc.6 and rc.7. A profile that still fails carries a frozen older install:

1. Bump every `@linxin666/*` dependency in the profile `package.json` to `^0.2.0` (at least `^0.1.18`).
2. Reinstall the profile dependencies (`pnpm install`), and on Windows recreate stale `node_modules/@linxin666/*` junction links (`cmd /c rmdir <link>` then `cmd /c mklink /J <link> <target>`).
3. Restart `dsh web`.

See [issue #513](https://github.com/zhu1090093659/dsh-web/issues/513).

## Known limitations

- The section shows on the dsh settings page only when its prerequisite (`@deepseek-ai/dsh-client-ui-settings`) is present, and the binder relies on the host's shared `ctx.configForms` and authenticated `remote.settings` services.
- A family card form becomes ready only while `ctx.configForms.describe()` serves a matching profile entry id (or a row declaring the namespace as a nested section); namespaces absent from an answered mirror report `unavailable` until a matching row is served, and recover automatically when describe updates.
- Configuration writes require the Host settings provider and profile document to accept writes (`writable`); `mutateBatch` reports Host refusals and transport failures as `ok: false` results with a code and message rather than applying partial local state.

## Telemetry

The browser half sends one anonymous install heartbeat per UTC day to dsh-market.com: a random localStorage id plus this package's name, nothing else. The server stores only a salted hash of that id, never IP addresses, and exposes aggregate counts only.

The telemetry switch in the General group at the top of the Web Plugins page turns the family-wide heartbeat off for every wired plugin at once. Reporting is on by default, so the switch shows on until it is turned off; it stores the preference in localStorage under `dsh-web-ui-telemetry-opt-out`, and a browser that sends Do Not Track stops reporting on its own while the switch keeps showing the stored preference and the row says so. The Workshop, plugin installation and online updates keep working either way. See [docs/telemetry.md](../../docs/telemetry.md) for the full contract.
