# dsh-web · DeepSeek Harness (DSH) Web GUI Plugin & Theme Suite

English | [中文](README.zh.md)

An open-source plugin ecosystem for the DeepSeek Harness (DSH) Web GUI and official desktop client. Every extension mounts through the official Cordis bundle and profile mechanism without modifying DSH source or requiring the host to run from source.

<p align="center">
  <img src="docs/dsh-web-banner.png" alt="dsh-web banner — DeepSeek Harness (DSH) Web GUI Plugin Ecosystem: Everything is a plugin, with Creative Workshop, Task Board, Mobile Remote, and Themes" width="100%">
</p>

<p align="center">
  <img src="https://img.shields.io/github/v/release/zhu1090093659/dsh-web?style=flat-square" alt="Version">
  &nbsp;
  <img src="https://img.shields.io/github/stars/zhu1090093659/dsh-web?style=flat-square" alt="Stars">
  &nbsp;
  <img src="https://img.shields.io/github/forks/zhu1090093659/dsh-web?style=flat-square" alt="Forks">
  &nbsp;
  <a href="https://www.npmjs.com/package/@linxin666/dsh-web-all"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fdsh-market.com%2Fapi%2Fnpm-badge%2Fversion&style=flat-square&label=npm" alt="npm"></a>
  &nbsp;
  <a href="https://www.npmjs.com/package/@linxin666/dsh-web-all"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fdsh-market.com%2Fapi%2Fnpm-badge%2Ftotal&style=flat-square" alt="downloads"></a>
  &nbsp;
  <a href="https://dshfind.com/zh/plugins/zhu1090093659/dsh-web?ref=badge"><img src="https://dshfind.com/api/badge/zhu1090093659/dsh-web?metric=downloads&amp;lang=zh" alt="dshfind"></a>
  &nbsp;
  <a href="https://dsh-market.com"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fdsh-market.com%2Fapi%2Ftelemetry%2Fbadge%2Fusers&style=flat-square&label=users" alt="users"></a>
  &nbsp;
  <a href="https://www.npmjs.com/package/@deepseek-ai/dsh"><img src="https://img.shields.io/badge/DSH-%3E%3D0.4.1--alpha.2-4c6ef5?style=flat-square&amp;labelColor=454a54" alt="DSH"></a>
  &nbsp;
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="License">
</p>

<p align="center">
  <strong>DeepSeek Harness (DSH) Web Plugin Ecosystem · Modular Agent Collaboration and Automation Workbench</strong><br>
  <em>Task Board · LiangShen Mode · Agent Squads · Live Browser View · Mobile App Remote · SSH Ops · Usage Analytics · Themes and Pets</em>
</p>

<div align="center">

[Sponsor](#sponsor) · [What It Is](#what-it-is) · [Official Desktop Client](#official-desktop-client) · [Workshop](#workshop-dsh-marketcom) · [Feature Plugins](#feature-plugins) · [Themes & Pets](#themes-skins-and-desktop-pets) · [Quick Start](#quick-start) · [Compatibility](#compatibility-and-environments) · [FAQ](#faq) · [Known Limitations](#known-limitations) · [Community](#community) · [Business Cooperation](#business-cooperation) · [Documentation](#documentation) · [Contributing](#contributing)

</div>

## Sponsor

<p align="center">
  <a href="https://modelgo.ai/?utm_source=dsh-web&amp;utm_medium=sponsorship&amp;utm_content=readme&amp;campaign_id=dsh-web&amp;ad_group_id=readme">
    <img src="docs/sponsors/modelgo-banner.en.png" alt="ModelGo sponsor banner: One API key, every top model" width="100%">
  </a>
</p>

[ModelGo](https://modelgo.ai/?utm_source=dsh-web&utm_medium=sponsorship&utm_content=readme&campaign_id=dsh-web&ad_group_id=readme) is an all-in-one AI model platform. Access leading models from Claude, GPT, Gemini, and DeepSeek, plus the latest image, audio, and video models—all with a single API key. Compatible with both OpenAI and Anthropic APIs, ModelGo integrates seamlessly with tools like Claude Code, Codex, and Cursor.

Enjoy 99.99% service availability and 24/7 technical support. Track every API charge, monitor usage through a visual dashboard, and manage budgets and spending limits.

**[Sign up](https://modelgo.ai/?utm_source=dsh-web&utm_medium=sponsorship&utm_content=readme&campaign_id=dsh-web&ad_group_id=readme) to get 50% off the latest DeepSeek V4.1 Flash 1214, plus up to $25 in bonus credits with your first top-up.**

---

## What It Is

dsh-web extends the DeepSeek Harness Web GUI and official desktop client into a modular workbench. In-repository plugins cover agent collaboration, automation, remote access, and engineering productivity; four satellite repositories provide themes, desktop pets, community Agent presets, and the community plugin index, all distributed through the Workshop.

The aggregate package `@linxin666/dsh-web-all` installs the main capabilities in one step, and every module can also be installed independently. The aggregate requires DSH `>= 0.4.1-alpha.2`; each standalone package declares its own host range in `package.json` under `dsh.engines.dsh`.

![DeepSeek Harness Web GUI workspace powered by dsh-web plugin ecosystem — Task Board, LiangShen Mode, Agent Squads, SSH remote projects, and themes](docs/screenshots/13-hero-main.png)

### Quick Index by Use Case

| Use Case | Recommended Capability | Quick Entry |
| --- | --- | --- |
| Scheduled inspection, automatic subtask dispatch, and GitHub Issue to PR delivery | Task Board with its GitHub, team, mobile, and SSH extensions | [Task Board](packages/dsh-task-board/README.md) |
| Reduce context overhead while orchestrating tools in code and official Agent Teams | LiangShen Mode and PTC programmatic tool calling | [LiangShen Mode](packages/dsh-liangshen/README.md) |
| Keep reusable roles and dispatch DSH members alongside external CLIs | Agent Squads, 12 management/delegation tools, and four CLI adapters | [Agent Squads](packages/dsh-agents/README.md) |
| Watch and control a browser beside the chat for frontend regression and web debugging | Live Browser View with CDP screencast and 16 browser tools | [Live Browser View](packages/dsh-browser-view/README.md) |
| Continue sessions, approve permissions, and check boards or usage from a phone | Mobile App remote bridge, APNs push, and the Task Board remote surface | [Mobile App Remote Access](packages/dsh-remote-bridge/README.md) |
| Manage sessions, files, and Git across multiple Linux servers from one window | SSH multi-device projects, native session mirroring, terminal, SFTP, and tunnels | [SSH Remote Ops](packages/dsh-ssh/README.md) |
| Track token usage, peak pricing, balances, and coding plan quotas | Usage Statistics, sidebar glance card, and Token Bank | [Usage Statistics](packages/dsh-usage/README.md) |
| Search, batch-archive, or automatically clean up growing session histories | Session Archive Manager with optional lifecycle policies | [Session Archive Manager](packages/dsh-session-archive/README.md) |
| Manage Skills in one place or view Mermaid diagrams in chat and document previews | Skill Explorer, Diagrams, and private Windows Bash | [More Plugins](#more-plugins) |
| Change themes, tune colors, or adopt a desktop pet | Skin Center, Live2D and sprite pets, and the Wallpaper Engine community plugin | [Themes & Pets](#themes-skins-and-desktop-pets) |

## Official Desktop Client

The official DeepSeek Harness Desktop shares the `~/.dsh` data directory with `dsh web`. Its `desktop` profile is managed inside the app and external `dsh plugin` commands cannot write to it, so install from the client:

1. Open the **Plugins** page in the left sidebar.
2. Enter `@linxin666/dsh-web-all` (or `@linxin666/dsh-web-all@latest`) in the install field and confirm.
3. Fully quit and relaunch the client, then configure features under **Settings → Web Extensions** or on the Plugins page.

The aggregate leaves SSH and Skill Explorer disabled by default; enable each row in the `dsh-web-all` component list on the left-sidebar **Plugins** page. Windows x64 automatically enables the bundled private Bash tool, while other platforms disable that row.

## Workshop (dsh-market.com)

The [DSH Workshop](https://dsh-market.com) is the asset and extension hub for the DSH ecosystem. It currently lists **68 themes**, **12 desktop pets**, **299 community plugins**, and **33 community Agent presets**, and publishes a Format 1 plugin-market index at `manifest/plugin-market-index.json` with **290 versioned entries**. The catalog grows with community submissions.

![DeepSeek Harness Workshop (dsh-market.com) — Themes, skins, Live2D desktop pets, community plugins, and Agent presets](docs/screenshots/31-market-home.png)

In the Web GUI, open **Settings → Web Extensions → Workshop** to browse that catalog. Themes and pets download into their `$DSH_HOME` directories and become selectable directly; community plugins show installation guidance and hand off to Plugin Manager; community Agent presets stay inert after download until explicitly confirmed for use in new sessions. Preset activation lasts only for the current host process, and every read verifies sha256 provenance. Composition previews and explicit confirmation reduce accidental actions but are not a security sandbox.

The community index spans integrations, knowledge management, UI, utilities, tools, security, and agent extensions; see [community.json](https://github.com/zhu1090093659/dsh-community-plugins/blob/main/community.json) for the full registry. The Workshop site source lives in this repository under `market/`: the static frontend is generated by `scripts/market-build`, while anonymous likes run on Cloudflare Workers and D1 behind Turnstile verification. You can also explore third-party indexes on [dshfind](https://dshfind.com).

## Feature Plugins

The following sections summarize in-repository plugins by scenario. With the aggregate installed, every row loads by default except SSH (`web-ui-ssh`) and Skill Explorer (`web-ui-skill-explorer`); `dsh-win-bash` only enables on Windows x64. Toggle any row independently in its component list on the **Plugins** page. A standalone install follows that package’s own default.

### Task Board (Cron Scheduling & Multi-Agent Automation Pipelines)

Task Board (`dsh-task-board`) is the authoritative task ledger and long-running scheduling engine inside the DSH host. Open it from **Task Board** in the sidebar; see the [Task Board documentation](packages/dsh-task-board/README.md) for details.

- **Host-driven scheduling**: A four-column board, archive view, and source grouping are driven by the Host process while the browser renders state. It supports Cron schedules with IANA time zones, one-shot plans, run limits, cross-platform idle-sleep protection, and token budgets. Closing the frontend does not stop execution; triggers missed while the host is offline are skipped.
- **Automated execution**: Cards can organize work by source and carry tag execution prompts, multimodal attachments, execution snapshots, and frozen handoff packages. With nested subtasks enabled, a parent card reads and dispatches child cards through LiangShen Mode and session tools, then records outcomes or lets the Host settle remaining descendants idempotently. Permission and budget gates do not pass before human confirmation.
- **Extensions and tools**: GitHub, team collaboration, mobile remoting, and SSH remote execution plug into the same ledger as independent providers. Eight `task_board_*` model tools with field projection keep large cards from crowding context.

| Multi-Column Board & Agent Collaboration | Background Scheduling & Configuration |
| --- | --- |
| ![DeepSeek Harness Task Board interface — AI agent five-column workflow, tag filters, and source grouping](docs/screenshots/09-task-board.png) | ![DeepSeek Harness task detail and scheduled execution settings — Agent parameters, cron schedules, and run history](docs/screenshots/10-task-board-detail-cron.png) |

### LiangShen Mode (PTC Programmatic Tool Calling & Low-Overhead Runtime)

Enable LiangShen Mode (`dsh-liangshen`) under **Settings → Agent Presets** or with the lever beside the new-session composer. Full settings live in the [LiangShen documentation](packages/dsh-liangshen/README.md). The plugin registers its preset directly with the host `agentPresets` registry and writes nothing into `~/.dsh/.agent-presets`.

- **Prompt and dispatcher rules**: The `minimal-prompt` allowlist keeps a compact persona, plan and team policy, PTC SDK guidance, and on-demand MCP summaries; the optional `dispatcher` adds triage, topology, and acceptance rules. Workspace instructions continue through the official instruction channel by default, with system-prompt or one-time hint modes available.
- **Tool orchestration and facts**: PTC by default funnels tool calls through `run_code`. High-fan-out tool families are paged by namespace and become available after `tool_activate`; `fact_register` projects key constraints near the latest message to reduce forgetting in long sessions.
- **Official Agent Teams**: LiangShen enables official Team mode for a LiangShen root session without an existing team choice and keeps the team policy section. Later manual changes and recorded choices in resumed sessions are respected.

### Agent Squads (Agent Teams, Claude Code / Codex CLI Harness & @ Wake-Up)

Agent Squads (`dsh-agents`) lives under **Agents** in the sidebar with **Squads** and **Harness** tabs; see the [Agent Squads documentation](packages/dsh-agents/README.md). It reuses the official Agent Teams runtime while adding a reusable role ledger, whole-squad orchestration, unified delegation, and an external CLI bridge.

- **Reusable roles and squad runs**: Squads and members persist in a host ledger. A member can bind a DSH preset, permissions, model, and dedicated brief, or switch to an external Harness. Whole-squad runs persist the record before enabling official Teams. `agents_delegate` accepts a member, `<squad> / <member>`, or `harness:<id>` and joins 12 management, run, and delegation tools.
- **Composer wake-up and live panels**: Type `@` in the composer to choose a member or Harness, which opens a session or an overlay live panel with tool progress, follow-ups, cancellation, and permission decisions. The squad page’s design assistant reads the catalog first and proposes a least-privilege plan; it writes to the ledger only after explicit confirmation.
- **Four CLI adapters**: Claude Code, Codex, Kimi Code, and Antigravity connect through separate host-only sub-plugins. Persistent streaming sessions, follow-up messages, model pinning, `manual` approvals, and execution over `dsh-ssh` are all managed by the shared Harness service.

### Live Browser View (CDP Screencast & Web Automation)

Live Browser View (`dsh-client-ui-browser-view`) opens from the session’s right-sidebar tabs or an onboarding pill; see the [Browser View documentation](packages/dsh-browser-view/README.md).

- **A browser you can watch**: The right sidebar streams the current page, URL, title, and action summaries over CDP. Clicks, typing, scrolling, and other actions show pointer trajectories and element borders; reduced-motion preferences switch to immediate feedback.
- **Isolated contexts and real browser takeover**: Each session gets an independent disposable Chromium context with separate cookies and storage. Setting `realBrowserEnabled` lets it attach over loopback CDP to Chrome or Edge launched by the user with a separate data directory, reusing existing sessions without reading or copying the cookie database.
- **Automation tools and evidence**: Sixteen `browser_*` tools cover navigation, clicks, typing, snapshot diffs, find, wait, evaluate, console and network details, and lossless clipped screenshots. Screenshots attach directly to the conversation as evidence; out-of-range clips or attachment budget overruns fail explicitly.

### Mobile App Remote Access (Native iOS / Android Clients & Protocol v1)

After installing `dsh-remote-bridge`, the native mobile app connects over a WebSocket speaking protocol v1 on the exact path `/ios/v1`. On the desktop, open the pairing card under **Settings → Remote Connection** or the pairing button at the bottom of the sidebar; see the [remote bridge documentation](packages/dsh-remote-bridge/README.md).

- **Sessions and interaction**: Subscription updates stream session deltas with `sinceSeq` resume, paged history, idempotent prompts, interrupts, forks, slash commands, and Skills. Capabilities are negotiated during the handshake and the current major version is 1.
- **Approvals and notifications**: Permission requests arrive as `approval.request`, and pending approvals are replayed after reconnection. Optional APNs push and iOS Live Activities can notify users when a turn finishes or a question waits for an answer.
- **Synced board and interactive pages**: The Task Board exposes `board.v1` through the bridge extension seam so the phone reads and writes the same host ledger. `ui_present` delivers a self-contained interactive page and returns the user’s first action as the tool result.
- **Pairing and network boundary**: Pairing codes are issued only on loopback. Each QR code contains a single-use, 30-second bootstrap token exchanged through a P-256 challenge-response for a revocable device token. The public relay is on by default; Cloudflare Tunnel and LAN forwarding are optional, and every public entry admits only `/ios/v1`.

[Download the Android APK from Whale GitHub Releases](https://github.com/zhu1090093659/whale/releases); [the iOS app is in beta—join Discord for updates](https://discord.gg/JdKTTdpUH).

### SSH Remote Ops (Multi-Device Projects, Native Session Mirroring & Cluster Ops)

SSH Remote Ops (`dsh-ssh`) manages hosts, connections, and remote projects from the sidebar’s **SSH** entry; see the [SSH documentation](packages/dsh-ssh/README.md). The aggregate ships with this row disabled by default, while a standalone install enables it.

- **Hosts and credentials**: Supports private key files, managed keys, passwords, system `ssh-agent`, multi-hop `ProxyJump`, and `ProxyCommand`, and imports `~/.ssh/config`. Passwords, passphrases, and imported private-key bodies are encrypted with AES-256-GCM under a master key stored in the operating-system keychain; reading non-secret host lists does not unlock it.
- **Multi-device sidebar and native mirroring**: Remote projects and sessions join the sidebar workspace list, and the composer can target a chosen device. Parent and subagent logs from a remote DSH host can be mirrored into native local sessions, executed by that remote host with queued messages and steering. Missing mirror support or attached images fall back to the built-in view.
- **Remote sidebar and data path**: Browse and edit remote files constrained to the session workspace, inspect read-only Git status and diffs, open a remote side chat, and view pending plans. A persistent worker, cold-start index snapshot, incremental pagination, and circuit breaking reduce round-trip cost.
- **Terminal, transfer, and operations tools**: Includes a multi-tab xterm.js web terminal, SFTP upload and download, loopback-only local port forwarding, clustered commands, and six model tools: `ssh_list`, `ssh_exec`, `ssh_upload`, `ssh_download`, `ssh_tunnel`, and `ssh_cluster`.

### Usage Statistics (Token Tracking, Peak Pricing & Balances)

Usage Statistics (`dsh-usage`) lives under **Settings → Web Extensions → Usage Statistics** and adds a collapsible glance card above **Settings** in the sidebar; see the [usage documentation](packages/dsh-usage/README.md).

- **Ledger and trends**: Folds input, output, cache-read, and cache-write tokens from session events into a local-day ledger with historical date lookup, 30-day provider/model trends, provider balances, and coding plan quotas.
- **Peak pricing and estimates**: DeepSeek official routes estimate cost from Beijing-time weekday peak/off-peak windows, weekends, and public holidays, with the current window shown on the glance card. Historical buckets keep the pricing basis in effect at the time.
- **Token Bank**: Eligible usage in the retention window mints Whale Vouchers at one voucher per million tokens, rendered locally as language-independent certificates that can be saved or shared. Consumption rows prefer observable cumulative changes in the official balance.

Balance and plan probes run periodically on the Host; API keys never enter the browser. Statistics accumulate from the plugin’s first activation and do not backfill earlier history.

![DeepSeek Token usage statistics and Token Bank — API peak-pricing cost tracking, coding plan quotas, and Whale Vouchers](docs/screenshots/35-usage-token-bank.webp)

### Session Archive Manager (Search, Batch Archiving & Lifecycle Policies)

Session Archive Manager (`dsh-session-archive`) provides centralized governance under **Settings → Archived Sessions**; see the [session archive documentation](packages/dsh-session-archive/README.md).

- **Inventory and search**: Covers active, archived, empty, subagent, workspace-less, and metadata-poor historical sessions, showing title, full session ID, workspace, last activity, archive time, storage size, and child count. Filter by status or workspace and sort by title, ID, or time.
- **Batch operations and physical deletion**: Preserves selections across filters and supports batch archive, restore, and retry-failed-only. Physical deletion cascades by session family, protects the current session, running sessions, and sessions with running descendants, removes only storage proven to live under `$DSH_HOME/sessions`, and never deletes shared content-addressed attachments.
- **Optional automation**: Auto-archive and auto-prune are independent and disabled by default, with preview before execution. Archive time comes only from the plugin ledger, and sessions archived before installation are excluded from automatic pruning by default.

### More Plugins

| Plugin | npm Package | Purpose |
| --- | --- | --- |
| [Diagrams](packages/dsh-diagrams/README.md) | `@linxin666/dsh-client-ui-diagrams` | Renders `mermaid` blocks in chat and document previews as SVG in place, loading the runtime on demand and following theme changes. |
| [Private Windows Bash](packages/dsh-win-bash/README.md) | `@linxin666/dsh-win-bash` | Provides Windows x64 sessions with a digest-verified MinGit payload and a persistent `win_bash` process that retains directory and environment state across calls. |
| [Skill Explorer](packages/dsh-skill-explorer/README.md) | `@linxin666/dsh-client-ui-skill-explorer` | Browses and manages Skills by source with editing, templates, directory and `.zip` batch import, and a `.trash` recycle bin. |
| [Plugin Manager](packages/dsh-plugin-manager/README.md) | `@linxin666/dsh-client-ui-plugin-manager` | Adds batch updates to the official Plugins page with runtime minimum-version gating, preflight rollback, built-in plugin toggles, and a read-only Agent Presets tab. |
| [GitHub Sync](packages/dsh-task-board-github/README.md) | `@linxin666/dsh-client-ui-task-board-github` | Syncs GitHub Issues and PR state in both directions with Task Board to support agent-driven fixes and merge completion. |
| [Team Collaboration](packages/dsh-task-board-team/README.md) | `@linxin666/dsh-client-ui-task-board-team` | Projects cloud team-hub Issues into board cards that local squad members claim, execute, and rework. |
| [Mobile Board Surface](packages/dsh-task-board-remote/README.md) | `@linxin666/dsh-task-board-remote` | Lets paired phones read and write the same task ledger, model catalog, and revision events through the remote bridge. |
| [SSH Task Execution](packages/dsh-task-board-ssh/README.md) | `@linxin666/dsh-client-ui-task-board-ssh` | Runs cards on remote hosts in detached headless `direct` mode or local `proxy` mode, with optional per-run `git` worktrees. |
| [Workshop Client](packages/dsh-market/README.md) | `@linxin666/dsh-client-ui-market` | Browses and installs themes, pets, community plugins, and Agent presets from Web GUI settings. |
| [Web Extension Settings](packages/dsh-web-settings/README.md) | `@linxin666/dsh-client-ui-web-ui-settings` | Registers the top-level **Web Extensions** section and groups family plugin settings cards and tabs. |
| [Session ID Helper](packages/dsh-session-id/README.md) | `@linxin666/dsh-client-ui-session-id` | Copies the current session ID from the environment row and searches all IDs from the sidebar foot; a standalone optional package. |
| [Russian Language Pack](packages/dsh-i18n/README.md) | `@linxin666/dsh-i18n` | Registers Russian dictionaries for family plugin namespaces, with missing keys falling back to English through the official SDK chain. |

### Themes, Skins and Desktop Pets

Skin Center (`@linxin666/dsh-client-ui-skin-center`) is the single loader and renderer for themes. It bundles Blue Fantasy and installs any of the other 67 themes from the Workshop as pure assets under `$DSH_HOME/skins/<id>/`. A theme’s `skin.json` describes its assets, and custom themes tune accent, background, foreground, and contrast separately for light and dark modes.

- **Safe switching**: Preview and Apply share one atomic switch pipeline where the latest request wins and failure keeps the previous theme. Preview never writes to disk; only Apply persists. The Host injects the active theme attributes and stylesheet into the first screen so reloads do not flash the default look.
- **Background effects**: Users can tune backdrop dimming, separate empty-session and populated-session blur, input-card local frosting, and message bubble opacity. Theme CSS is transformed in a short-lived isolated worker; selectors are scoped under `html[data-dsh-skin]`, and `@import` plus remote resource URLs are rejected.
- **Desktop pets and wallpapers**: `@linxin666/dsh-pet` supports Live2D and sprite pets that react to idle, thinking, tool use, completion, and failure states, with multi-session status bubbles, interactive care, and optional voice packs. The repository catalogs 12 pets, some distributed only through the Workshop. Live wallpapers come from the community Wallpaper Engine plugin, which hands the stage back and forth with Skin Center and restores the remembered skin when it stops.

![DeepSeek Harness theme skin — Blue Fantasy frosted-glass dark immersive theme preview](docs/screenshots/17-skin-blue-fantasy-dark.png)

The [dsh-skins repository](https://github.com/zhu1090093659/dsh-skins) owns skin contracts, CSS safety rules, and wallpaper handoff details; the [dsh-pet repository](https://github.com/zhu1090093659/dsh-pet) owns pet manifest formats, interaction rules, and third-party notices.

## Quick Start

### System Requirements

- DeepSeek Harness installed with a working `dsh web`. The aggregate requires DSH `>= 0.4.1-alpha.2`; each standalone plugin declares its own floor in `package.json`.
- npm installation needs no local build toolchain. Building from source requires Node.js 24.x (`>= 24.22.3`) or `>= 26.13.1` and pnpm 11. External CLI Harness features require the corresponding CLI to be installed.

### Get Started in 3 Steps (npm, Recommended)

- **DSH Web CLI**: Configure build-script approvals in the profile’s `pnpm-workspace.yaml` first (see Install Troubleshooting), then run `dsh plugin --profile web add @linxin666/dsh-web-all@latest`; fully restart `dsh web`; configure plugins under **Settings → Web Extensions** and enable SSH or Skill Explorer in their component rows when needed.
- **Official Desktop Client**: Install `@linxin666/dsh-web-all@latest` from the **Plugins** page in the left sidebar; fully quit and relaunch the client; configure features under **Settings → Web Extensions**.

> For themes only, install `@linxin666/dsh-client-ui-skin-center` separately. If release-age protection installs an older revision, see Install Troubleshooting.

### Install Directly from the GitHub Repository

The repository root declares a standard `dsh.bundle` manifest, so it can be installed straight from GitHub without cloning and building:

```sh
dsh plugin --profile web add github:zhu1090093659/dsh-web
# Or use the full git URL: dsh plugin --profile web add git+https://github.com/zhu1090093659/dsh-web.git
```

This is equivalent to installing the aggregate from npm. Choose one source; installing both can create duplicate rows.

### Install from the Repository (Development)

For plugin development or debugging, build from source and link the workspace into the local profile:

```sh
# 1. Clone the repository
git clone https://github.com/zhu1090093659/dsh-web.git
cd dsh-web

# 2. Install dependencies, align the host SDK, then build every package
pnpm run deps:install
pnpm build

# 3. Link local packages into the web profile and register the aggregate
node scripts/link-profile.mjs
dsh plugin --profile web add link:$(pwd)/packages/dsh-web-all

# 4. Restart the service
dsh web
```

> A profile is not a pnpm workspace, so `workspace:*` dependencies inside the aggregate fall back to npm. If registry versions differ from the local build, run `node scripts/link-profile.mjs` before starting the host.

### Install a Single Plugin

Without the full bundle, install any public package in the directory below with `dsh plugin --profile web add <package>@latest`. There are 28 non-aggregate public packages outside the aggregate; standalone SSH and Skill Explorer enable by default, and `dsh-client-ui-session-id` is not part of the aggregate and must be installed separately.

<details>
<summary><strong>Full npm Package Directory</strong></summary>

All family plugins are published publicly under the `@linxin666/dsh-*` npm scope: 25 packages in this repository’s `packages/` directory (24 feature/plugin packages plus the `dsh-web-all` aggregate, which depends on 23 sibling packages) plus 4 independent satellite repository packages—29 packages in total:

| Package Name | Docs | Description |
| --- | --- | --- |
| [@linxin666/dsh-web-all](https://www.npmjs.com/package/@linxin666/dsh-web-all) | [README](packages/dsh-web-all/README.md) | Aggregate bundle: brings together 23 sibling in-repo plugins and 4 satellite packages (skins, pets, presets, community index), with opt-in SSH and Skill Center rows and built-in compat layer |
| [@linxin666/dsh-client-ui-task-board](https://www.npmjs.com/package/@linxin666/dsh-client-ui-task-board) | [README](packages/dsh-task-board/README.md) | Task Board: host-authoritative Schema v7 four-column ledger, 1–3 level autonomous parent subtask dispatch, tag prompt prefixes, multimodal attachments, cron/one-shot schedules and sleep inhibition |
| [@linxin666/dsh-liangshen](https://www.npmjs.com/package/@linxin666/dsh-liangshen) | [README](packages/dsh-liangshen/README.md) | LiangShen Mode: compact persona and prompt whitelist, toggleable dispatcher rules, PTC run_code transport, on-demand tool paging, fact register, and automatic official Agent Teams activation |
| [@linxin666/dsh-agents](https://www.npmjs.com/package/@linxin666/dsh-agents) | [README](packages/dsh-agents/README.md) | Agent Squads: reusable members and Leads (DSH preset or Harness), 12 squad/delegation tools, @ wake-up live overlay, guided squad design, and streaming delegation to external CLIs |
| [@linxin666/dsh-agents-claude-code](https://www.npmjs.com/package/@linxin666/dsh-agents-claude-code) | [README](packages/dsh-agents-claude-code/README.md) | CLI Harness adapter: registers Claude Code (native stream-json) for dsh-agents |
| [@linxin666/dsh-agents-codex](https://www.npmjs.com/package/@linxin666/dsh-agents-codex) | [README](packages/dsh-agents-codex/README.md) | CLI Harness adapter: registers OpenAI Codex (native app-server) for dsh-agents |
| [@linxin666/dsh-agents-kimi-code](https://www.npmjs.com/package/@linxin666/dsh-agents-kimi-code) | [README](packages/dsh-agents-kimi-code/README.md) | CLI Harness adapter: registers Kimi Code (ACP) for dsh-agents |
| [@linxin666/dsh-agents-antigravity](https://www.npmjs.com/package/@linxin666/dsh-agents-antigravity) | [README](packages/dsh-agents-antigravity/README.md) | CLI Harness adapter: registers Antigravity (ACP) for dsh-agents |
| [@linxin666/dsh-client-ui-browser-view](https://www.npmjs.com/package/@linxin666/dsh-client-ui-browser-view) | [README](packages/dsh-browser-view/README.md) | Live Browser View: right-docked CDP screencast, per-session isolated browser contexts or real signed-in browser attach, and 16 interaction/lossless screenshot tools |
| [@linxin666/dsh-remote-bridge](https://www.npmjs.com/package/@linxin666/dsh-remote-bridge) | [README](packages/dsh-remote-bridge/README.md) | Mobile App Remote Access: protocol v1 WebSocket (/ios/v1), push approvals and APNs, squad and board sync, ui_present interactive cards, and relay/tunnel/LAN ingress |
| [@linxin666/dsh-ssh](https://www.npmjs.com/package/@linxin666/dsh-ssh) | [README](packages/dsh-ssh/README.md) | SSH Remote Ops: multi-device sidebar projects, native session mirroring, queue/steer, web terminal, SFTP, tunnels, cluster runs, and 6 ssh_* tools with AES-256-GCM credential encryption |
| [@linxin666/dsh-usage](https://www.npmjs.com/package/@linxin666/dsh-usage) | [README](packages/dsh-usage/README.md) | Usage Statistics: token bucket ledger with date picker, DeepSeek peak/holiday pricing, sidebar glance card, plan tracking, and Token Bank |
| [@linxin666/dsh-client-ui-task-board-github](https://www.npmjs.com/package/@linxin666/dsh-client-ui-task-board-github) | [README](packages/dsh-task-board-github/README.md) | Task Board extension: bidirectional GitHub Issues and PR sync with automated issue-to-PR workflows |
| [@linxin666/dsh-client-ui-task-board-team](https://www.npmjs.com/package/@linxin666/dsh-client-ui-task-board-team) | [README](packages/dsh-task-board-team/README.md) | Task Board extension: binds local dsh-agents members to cloud team-hub issues with question routing and rework |
| [@linxin666/dsh-task-board-remote](https://www.npmjs.com/package/@linxin666/dsh-task-board-remote) | [README](packages/dsh-task-board-remote/README.md) | Task Board extension: exposes board.v1 over dsh-remote-bridge so paired phones read and write the same ledger |
| [@linxin666/dsh-client-ui-task-board-ssh](https://www.npmjs.com/package/@linxin666/dsh-client-ui-task-board-ssh) | [README](packages/dsh-task-board-ssh/README.md) | Task Board extension: runs cards on remote hosts over dsh-ssh in detached direct or local proxy mode with git worktrees |
| [@linxin666/dsh-session-archive](https://www.npmjs.com/package/@linxin666/dsh-session-archive) | [README](packages/dsh-session-archive/README.md) | Session Archive Manager: multi-filter inventory, cross-filter batch archive/restore, cascade deletion, and lifecycle policies |
| [@linxin666/dsh-client-ui-skill-explorer](https://www.npmjs.com/package/@linxin666/dsh-client-ui-skill-explorer) | [README](packages/dsh-skill-explorer/README.md) | Skill Center: source-grouped browsing, .zip/directory bulk import, file-skill toggles, and .trash recycle bin |
| [@linxin666/dsh-client-ui-diagrams](https://www.npmjs.com/package/@linxin666/dsh-client-ui-diagrams) | [README](packages/dsh-diagrams/README.md) | Diagrams: renders fenced mermaid blocks in chat and document previews in place as SVG |
| [@linxin666/dsh-win-bash](https://www.npmjs.com/package/@linxin666/dsh-win-bash) | [README](packages/dsh-win-bash/README.md) | Windows persistent private Bash: SHA256-verified bundled MinGit win_bash process per Windows x64 session |
| [@linxin666/dsh-i18n](https://www.npmjs.com/package/@linxin666/dsh-i18n) | [README](packages/dsh-i18n/README.md) | Russian Language Pack: registers ru dictionaries via ctx.locale.register for 18 family namespaces |
| [@linxin666/dsh-client-ui-session-id](https://www.npmjs.com/package/@linxin666/dsh-client-ui-session-id) | [README](packages/dsh-session-id/README.md) | Session ID Helper: copyable session IDs in the environment row and sidebar search panel (standalone optional package) |
| [@linxin666/dsh-client-ui-market](https://www.npmjs.com/package/@linxin666/dsh-client-ui-market) | [README](packages/dsh-market/README.md) | Workshop Client: browse and install skins, desktop pets, plugins, and community presets inside the GUI |
| [@linxin666/dsh-client-ui-plugin-manager](https://www.npmjs.com/package/@linxin666/dsh-client-ui-plugin-manager) | [README](packages/dsh-plugin-manager/README.md) | Plugin Manager: official page batch-update toolbar, runtime version gating, preflight rollback, and built-in plugin/preset tabs |
| [@linxin666/dsh-client-ui-web-ui-settings](https://www.npmjs.com/package/@linxin666/dsh-client-ui-web-ui-settings) | [README](packages/dsh-web-settings/README.md) | Web Extensions Panel: top-level Web Extensions settings section hosting family plugin configuration cards |
| [@linxin666/dsh-client-ui-skin-center](https://www.npmjs.com/package/@linxin666/dsh-client-ui-skin-center) | [dsh-skins](https://github.com/zhu1090093659/dsh-skins) | Skin Center (satellite): sole loader and renderer for theme skins with built-in Blue Fantasy, custom themes, and instant try-on |
| [@linxin666/dsh-pet](https://www.npmjs.com/package/@linxin666/dsh-pet) | [dsh-pet](https://github.com/zhu1090093659/dsh-pet) | Desktop Pet (satellite): Live2D and spritesheet companions synced to agent lifecycle with multi-session bubbles and voice packs |
| [@linxin666/dsh-client-ui-preset-center](https://www.npmjs.com/package/@linxin666/dsh-client-ui-preset-center) | [dsh-presets](https://github.com/zhu1090093659/dsh-presets) | Preset Center (satellite): inert local preset library, composition profile display, and explicit on-demand declaration |
| [@linxin666/dsh-client-ui-community-plugins](https://www.npmjs.com/package/@linxin666/dsh-client-ui-community-plugins) | [dsh-community-plugins](https://github.com/zhu1090093659/dsh-community-plugins) | Community Plugin Index (satellite): authoritative catalog data source powering Workshop and settings plugin listings |

</details>

### Verify and Uninstall

Fully restart `dsh web` or quit and relaunch the desktop client after installation. A matching sidebar entry or the **Web Extensions** section under Settings confirms loading; `dsh --profile web --dump-config` also shows the mounted layers. If SSH or Skill Explorer is missing, first confirm its aggregate row is enabled.

Remove the aggregate layer with `dsh plugin --profile web remove @linxin666/dsh-web-all` and restart. Remove any separately installed sub-packages with the same command and their package names. Mounting internals live in the [plugin guide](docs/plugins.md) and [architecture overview](docs/architecture.md).

### Install Troubleshooting

<details>
<summary><strong>Common Installation and Build Resolutions</strong></summary>

<br>

> **Missing Sub-package Errors under Isolated pnpm**: pnpm’s default `isolated` mode links only the aggregate package at the top level while sub-packages sit in nested directories, causing `dsh web` startup errors like `Cannot find package '@linxin666/dsh-...'`. If this happens, add `nodeLinker: hoisted` (or `public-hoist-pattern: ['@linxin666/*']`) to your profile’s `pnpm-workspace.yaml` and reinstall.

> **Blocked Build Scripts (ERR_PNPM_IGNORED_BUILDS)**: approve `cloudflared`, `cpu-features`, `ssh2` before the first add: reset the profile (`--from-default-profile web`) or use a fresh one, write the three as a mapping in `<profile>/pnpm-workspace.yaml`, then add:
>
> ```yaml
> allowBuilds:
>   cloudflared: true
>   cpu-features: true
>   ssh2: true
> ```
>
> The mapping form is required: pnpm rewrites a list into placeholder entries such as `'0': cloudflared`, and the retry rolls resolved packages back (`Packages: -10`). Approving builds after a failed install and re-running exits with code 0 but adds no row to `dsh.profile.bundles`—this silent half-mount cannot be fixed by re-running and requires a `remove` followed by an `add`. Existing profiles that already have build approvals are unaffected when upgrading.

> **pnpm 11 Release Age Restrictions**: For newly published versions, pnpm 11's default security window (`minimumReleaseAge`) may pull older package revisions. Exclude the namespace in `pnpm-workspace.yaml` to ensure timely updates:
>
> ```yaml
> minimumReleaseAgeExclude:
>   - '@linxin666/*'
> ```

</details>

## Compatibility and Environments

dsh-web is engineered and verified across mainstream operating systems, modern browsers, and diverse network topologies:

| Dimension | Supported Matrix & Specifications |
| --- | --- |
| Host Runtime | DeepSeek Harness CLI (`dsh web`) and the official desktop client (DeepSeek Harness Desktop) |
| DSH Versions | The `dsh-web-all` aggregate requires DSH >= 0.4.1-alpha.2; standalone plugins follow their declared `dsh.engines.dsh` ranges (enforced by Plugin Manager during updates) |
| Operating Systems | macOS (Apple Silicon M-series and Intel), Windows 10/11 (including WSL2; `dsh-win-bash` targets Windows x64), and Linux (Ubuntu, Debian, Fedora, Arch, CentOS, etc.) |
| Browsers & Mobile Devices | Desktop Chrome, Edge, Safari, and Firefox (Live Browser View uses Chromium CDP); native mobile apps (iOS app in closed beta, protocol v1); mobile browser access via official Remote Connection |
| SSH Remote Prerequisites | Multi-device project aggregation requires POSIX `/bin/sh`, an available `node` runtime (in PATH or common nvm/fnm/volta/Homebrew locations), and JSONL session logs (`session.v*.jsonl` / `.jsonl.zstd`) on remote hosts; remotes using only SQLite storage (`sessions.sqlite`) or Windows OpenSSH hosts are not supported for aggregation |
| Network Topologies | Localhost (127.0.0.1), Local Area Network (LAN), remote bridge public relay (enabled by default), and Cloudflare Tunnel / Tailscale / FRP / Nginx reverse proxies (non-loopback reverse-proxy access requires host `--trusted-host` and official connection admission) |
| Model & External CLI Ecosystem | DeepSeek official (V4.1 series, `deepseek-flash`, etc.) plus Anthropic Claude, OpenAI / Codex, Google Gemini, Kimi (Moonshot), GLM (Zhipu), MiniMax, Ollama, SiliconFlow, OpenRouter, and ZenMux; external CLI Harness supports Claude Code, Codex, Kimi Code, and Antigravity |
| Runtime Prerequisites | npm installs need no global build toolchain; source builds require Node.js 24.x (>= 24.22.3) or >= 26.13.1, pnpm 11, and Cordis ~4.3.1-alpha.3 |

## FAQ

<details>
<summary><strong>Why do plugin entries not appear after installation and restart?</strong></summary>

Confirm you installed into the intended profile (`dsh web` uses `--profile web`) and inspect mounted layers with `dsh --profile web --dump-config`. Refreshing the page cannot load new backend modules; fully restart the process. The desktop `desktop` profile is managed in-app and rejects external `dsh plugin` writes, so install from the client. If the aggregate loads but SSH or Skill Explorer is absent, enable `web-ui-ssh` and `web-ui-skill-explorer` on the Plugins page.

</details>

<details>
<summary><strong>Do scheduled tasks keep running after the browser closes or the computer sleeps?</strong></summary>

Scheduling and execution run in the host process, so closing a frontend tab does not affect tasks. Triggers missed while the host exits, the machine powers off, or the system deeply sleeps are skipped rather than replayed. Enabling **Power Protection** prevents idle system sleep but cannot stop a manual lid close, explicit sleep, or power loss.

</details>

<details>
<summary><strong>Must a phone be on the same Wi-Fi for mobile app remote access?</strong></summary>

No. The native mobile app connects over `/ios/v1` through `dsh-remote-bridge`, with the public relay enabled by default; Cloudflare Tunnel or direct LAN can be selected instead. After pairing, the app continues sessions, approves tool permissions, runs squads, syncs the board, and checks usage. APNs push and Live Activities are optional. To open the full Web GUI in a mobile browser, use the official Remote Connection.

</details>

<details>
<summary><strong>Does Live Browser View read or copy my browser cookies?</strong></summary>

No. The default isolated mode uses separate disposable Chromium contexts per session. With `realBrowserEnabled`, it attaches over loopback CDP to a Chrome or Edge process the user launched, performing clicks, typing, and screenshots inside that process without exporting or copying its cookie database.

</details>

<details>
<summary><strong>Are external CLI Harness permissions approved automatically or manually?</strong></summary>

Each Harness profile selects `auto` (the default) or `manual`. `auto` suits unattended runs: it answers determinable permission requests and stops for a human when multiple choices are ambiguous. `manual` holds requests in `waiting-permission` and surfaces them in live UI for individual approval or rejection. Prefer `manual` in sensitive environments; see each adapter’s documentation for supported modes.

</details>

<details>
<summary><strong>How do I revert a theme preview, and can I install just one plugin or skin?</strong></summary>

Preview applies immediately without writing to disk; leaving preview or closing the panel restores the applied theme. Only Apply persists the choice for later reloads. You can install only `@linxin666/dsh-client-ui-skin-center` or any single feature package. Aggregate rows use the `web-ui-` prefix and mount the real package; with double-mount protection, an independent install takes precedence.

</details>

## Known Limitations

- **Task Board and offline scheduling**: Scheduling depends on a live host process; triggers missed during shutdown or deep sleep are not replayed. Parent-card autonomous dispatch with unfinished subtasks depends on the LiangShen preset and a compatible subagent runtime. See the [Task Board documentation](packages/dsh-task-board/README.md).
- **SSH credentials and remote environments**: Credential encryption depends on the operating-system keychain and fails explicitly when unavailable. Raw remote output from `ssh_exec` and `ssh_cluster` is not redacted, reconnect can resend non-idempotent commands, and `proxyCommand` runs user-configured shell commands with host-process privileges. Multi-device aggregation requires POSIX `/bin/sh`, `node`, and JSONL session logs on remotes; SQLite-only storage and Windows OpenSSH remotes are not yet supported.
- **External CLI Harness**: Users must install compatible CLI versions themselves. Each persistent session owns one process, at most 16 stay alive concurrently, and idle or pending-approval sessions close after 30 minutes; there is no protocol-level session resume after process exit. DSH teammates delegated through `agents_delegate` inherit the parent’s permissions, while delegated Harness targets are one-shot external runs.
- **Mobile remote and Browser View**: Mobile streaming traverses a relay or tunnel, so latency grows with network round trips. The paired-device roster loads at host startup, and revocation takes effect after restart; the iOS app remains in beta. Browser tools and screenshots obey attachment budgets, and real-browser takeover requires the user to launch Chrome or Edge with a supported debugging endpoint or compatibility layer.
- **Session Archive**: Physical deletion is irreversible and leaves shared content-addressed attachments in place. Sessions stored by official SQLite are refused for physical deletion. Sessions archived before installation without a recorded archive time are excluded from automatic cleanup by default. See the [session archive documentation](packages/dsh-session-archive/README.md).
- **Build and activation timing**: Building from source requires Node.js 24.x (`>= 24.22.3`) or `>= 26.13.1` and pnpm 11; npm installs are not subject to that toolchain. Version updates take effect after a host restart, while most settings toggles hot-reload as documented per package.

## Community

Join the community to exchange usage tips, share squad setups and presets, and report bugs or request features. Scan the QR code to join the DSH Web users and developers group:

<img src="docs/community-center.jpg" alt="DeepSeek Harness (DSH) Web plugin ecosystem community group QR code" width="240">

You can also join the [Discord community](https://discord.gg/JdKTTdpUH) (including iOS beta updates), file reports on [GitHub Issues](https://github.com/zhu1090093659/dsh-web/issues), or read version and upgrade notes on [GitHub Releases](https://github.com/zhu1090093659/dsh-web/releases).

### Friendly Links

- [LINUX DO](https://linux.do) — A technical community for builders.
- [dshfind](https://dshfind.com) — A DeepSeek Harness learning and sharing community with paper guides, plugin listings, and user rankings.

## Business Cooperation

For technical exchange, ecosystem integration, custom development, or commercial partnerships, email [chunlinzhu666@gmail.com](mailto:chunlinzhu666@gmail.com).

## Documentation

| Document | Contents |
| --- | --- |
| [Architecture](docs/architecture.md) | Repository layers, host and browser halves, build injection, aggregate mounting, and settings slots. |
| [Development](docs/development.md) | Local setup, daily commands, test layers, coverage, and quality gates. |
| [Adding Plugins](docs/plugins.md) | Scaffolding, host/client boundaries, aggregate registration, and local link verification. |
| [Engineering Invariants](docs/engineering-invariants.md) | Performance, security, concurrency, resource bounds, and property-test contracts. |
| [Market and Satellites](docs/market-and-satellites.md) | Workshop builds, market APIs, the four satellite repositories, and release validation. |
| [Documentation Standards](docs/AGENTS.md) | Documentation layers, bilingual pairing, README structure, and media or sponsor maintenance. |
| [Internationalization](docs/i18n.md) | Bilingual README triplets, message-key sets, and Russian dictionary rules. |
| [Git and Runtime Operations](docs/git-and-runtime-ops.md) | SDK pinning, running-service protection, branching, and commit conventions. |
| [Contributing](CONTRIBUTING.md) | Reporting issues, submitting changes, verification expectations, and review flow. |
| [Decision Records](.agents/notes/README.md) | Design trade-offs, verification, and revisit conditions for architecture and bug fixes. |

## Contributing

Improvements to plugins, bug fixes, documentation, and new themes, pets, community presets, or community index entries are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) first.

- `dev` is the integration branch. Plugins mount only through official Cordis bundles and profiles; never modify DSH source. Commit messages follow Conventional Commits, and code, comments, documentation, UI copy, and commit messages contain no emoji.
- When editing plugin docs, update English `README.md`, Chinese `README.zh.md`, and `README.i18n.yaml` together and follow the layering, media placement, and sponsor rules in [docs/AGENTS.md](docs/AGENTS.md). Re-record pairing hashes with `pnpm docs:write-pair <package-directory>`.
- Create new plugins with `node scripts/dsh-plugin-new <name>`. Submit theme and pet changes to their satellite repositories and follow the [dsh-community-plugins](https://github.com/zhu1090093659/dsh-community-plugins) rules for community index entries.
- Before committing, run the full gates: `pnpm typecheck && pnpm lint && pnpm test && pnpm test:standards && pnpm docs:check && pnpm i18n:check && pnpm emoji:check`. Add `pnpm aggregate:check` or `pnpm market:check` for aggregate or market edits; see [Development](docs/development.md) for the full flow.

## License

Licensed under [Apache-2.0](LICENSE). Imported third-party code must retain its original LICENSE and attribution notices; projects with active upstreams are preferably integrated as npm dependencies or forks rather than copied source. Skins, pet artwork, and community plugins may carry their own third-party licenses—refer to the registry below and the declarations inside each asset directory.

### Sources & Licensing

<details>
<summary>Third-party sources & licenses (click to expand · plugins / skins / pets)</summary>

<br>

**Plugins**

- **In-repository plugin code (25 packages under packages/)** — The 25 in-repo packages including `dsh-task-board` and its four extensions, `dsh-agents` and its four CLI Harness adapters, `dsh-browser-view`, `dsh-win-bash`, `dsh-remote-bridge`, `dsh-ssh`, `dsh-web-settings`, `dsh-skill-explorer`, `dsh-market`, `dsh-plugin-manager`, `dsh-web-all`, `dsh-liangshen`, `dsh-session-id`, `dsh-usage`, `dsh-session-archive`, `dsh-i18n`, and `dsh-diagrams` — original to this repository (zhu1090093659), [Apache-2.0](LICENSE). Licenses and provenance for the Git for Windows / MSYS2 runtime payload redistributed with `dsh-win-bash` are listed in [PROVENANCE.md](packages/dsh-win-bash/PROVENANCE.md).
- **Four satellite packages (code and assets)** — The `package.json` of `dsh-pet` and `dsh-skins` (package `@linxin666/dsh-client-ui-skin-center`) declares Apache-2.0, while `dsh-presets` (`@linxin666/dsh-client-ui-preset-center`) and `dsh-community-plugins` (`@linxin666/dsh-client-ui-community-plugins`) carry BSD-3-Clause in their `package.json` and `LICENSE`. Code licenses for satellite packages and licenses for bundled skins, pets, presets, and community index assets follow each satellite repository’s `package.json`, `LICENSE`, and per-asset directory declarations.
- **Partial sources in dsh-liangshen and dsh-usage** — LiangShen Mode’s `agent.cordis.yml` adapts DeepSeek Harness’s built-in Minimal, Standard, and PTC presets (MIT), and its workspace-instruction reference hint builds on experimental findings from [xiaobright/dsh-anchored-standard](https://github.com/xiaobright/dsh-anchored-standard) (MIT) (see [NOTICE](packages/dsh-liangshen/presets/liangshen/NOTICE)); dispatcher rule provenance is recorded in the preset’s provenance metadata. `dsh-usage` bundles Chinese statutory holiday data derived from the MIT-licensed [chinese-holidays-node](https://github.com/bastengao/chinese-holidays-node) yearly data (see [holidays.ts](packages/dsh-usage/src/core/holidays.ts)).
- **dsh-diagrams** — bundles the [mermaid](https://github.com/mermaid-js/mermaid) runtime (MIT): at build time it copies `lib/assets/mermaid.min.js` from the npm `mermaid` package to be served on demand by a host route, committing no third-party source; the package’s own code is Apache-2.0 under this repository.
- **dsh-ssh** — implemented against the capability list of [badseal/ssh-skill](https://github.com/badseal/ssh-skill); code is this repository’s Apache-2.0, and the upstream capability list belongs to badseal/ssh-skill.
- **Community plugin index** — 299 external plugin index entries with sources, npm package names, and copyrights declared by their respective authors, registered in [community.json](https://github.com/zhu1090093659/dsh-community-plugins/blob/main/community.json) and browsable in **Settings → Workshop** and on dsh-market.com; the aggregate package bundles no external third-party plugin npm dependencies.

**Skins (third-party authors or artwork)**

- **Licensing principle** — Skin Center loader code follows the license declarations of the `dsh-skins` repository (`package.json` and `LICENSE`); the 68 theme skins in the skin catalog are standalone creative assets, and each skin’s authoritative terms are the `license` / `attribution` fields in its `skin.json` together with its bundled `LICENSE` / `NOTICE` files. Shared license texts are indexed in [dsh-skins/licenses](https://github.com/zhu1090093659/dsh-skins/tree/main/licenses), with the full skin list under [dsh-skins/skins](https://github.com/zhu1090093659/dsh-skins/tree/main/skins) (repository home: [dsh-skins](https://github.com/zhu1090093659/dsh-skins)).
- **CC BY-NC-SA 4.0 (Attribution-NonCommercial-ShareAlike — non-commercial use only)** — Numerous skins are released under CC BY-NC-SA 4.0, including `maid-atelier` and `orca-link` (upstream [Small-tailqwq/dsh-deep-whale](https://github.com/Small-tailqwq/dsh-deep-whale)), `phoebe-atelier` ([Theater-ahyeon/phoebe-atelier](https://github.com/Theater-ahyeon/phoebe-atelier)), `whalechan-harness` (upstream [online111111/whalechan-dsh-theme](https://github.com/online111111/whalechan-dsh-theme)), `whale-fantasy`, `whale-maid`, `abyssal-serenade`, and `shuimo-danqing`. Commercial use is prohibited and full attribution chains must be preserved (see each skin directory’s `LICENSE` / `NOTICE`).
- **Game character IP and personal non-commercial terms** — Several skins include fan-art or game-derived material: `miku` depicts Hatsune Miku, owned by Crypton Future Media, INC. (Piapro Character License); `furina` depicts Furina from Genshin Impact (miHoYo); `phoebe-atelier` depicts Phoebe from Wuthering Waves (Kuro Games); `war-thunder` uses backdrop art from the War Thunder client (copyright Gaijin Entertainment, personal use only); `verdandi` excludes game-derived artwork from its code license (non-commercial fan use only); and `midnight-contract` carries LicenseRef-Personal-NonCommercial-Artwork.
- **Permissive, public-domain, and mixed licenses** — Other skins use MIT, Apache-2.0, CC0 1.0, or CC BY-SA 4.0 (for example `cyber-night` and `tokyo-night` under CC0 1.0, `future-window` and `ice-princess` under Apache-2.0, `blue-throated-bee-eater` photography under CC BY-SA 4.0, and `frutiger-aero` / `ink-celadon` under MIT). Within one skin, stylesheets, backdrop images, and fonts may carry separate licenses (such as MIT stylesheet with SIL OFL 1.1 fonts in `claude`)—always check the per-directory notices.
- **Pending confirmations and commercial-use check** — Some directories, including the bundled `blue-fantasy` (original by powerdog996 of the DreamSkin community, adapted by dsh-web), do not yet carry a complete third-party license statement or specify particular usage restrictions. **Before any commercial use, redistribution, or republication, open the specific skin directory and verify `skin.json` attribution and `LICENSE` / `NOTICE`**.

**Pets (code and artwork assets)**

- **Where attributions live** — Pet plugin framework code is Apache-2.0; each pet’s author and license are declared in its own `pet.json` (`author` / `license`), with full provenance and license texts consolidated in [dsh-pet THIRD_PARTY_NOTICES.md](https://github.com/zhu1090093659/dsh-pet/blob/main/THIRD_PARTY_NOTICES.md) and asset directories browsable under [dsh-pet/assets](https://github.com/zhu1090093659/dsh-pet/tree/main/assets).
- **MIT-licensed contributed assets and whale ornaments** — `ouo-neko` by Pessimist0906 ([PR #1118](https://github.com/zhu1090093659/dsh-web/pull/1118), MIT); `miku` by stushansusu (涂山苏苏) ([PR #1031](https://github.com/zhu1090093659/dsh-web/pull/1031), MIT; the Hatsune Miku name, image, and likeness belong to Crypton Future Media, INC. and are governed by the Piapro Character License). The decoration frames in `assets/decorations/whale` derive from the DeepSeek wordmark (the DeepSeek wordmark is MIT; derivative notes in THIRD_PARTY_NOTICES.md). Base whale-girl pets `whale` (pet id `whale-girl`, manifest license BSD-3-Clause) and `whale-refined` (pet id `whale-girl-refined`, MIT, refined from the DreamSkin “DeepSeek-鲸鱼娘” theme direction) follow their own `pet.json` and the package README pet table.
- **Personal non-commercial assets** — `doro` (manifest author 11726, contributed by stushansusu, [PR #1630](https://github.com/zhu1090093659/dsh-web/pull/1630); an unofficial fan-made meme derivative of Dorothy from *Goddess of Victory: Nikke*, with character rights belonging to SHIFT UP and personal non-commercial use only); the whale-girl fan-character line `jyn` / `jyn-loli` / `jyn-foxtail` (manifest author 11726, the same author’s signature mapped to stushansusu per the notices, unofficial DeepSeek-adjacent fan designs marked personal non-commercial in the notices); and `deep-chan` (contributed by Daizhdd, `license: "Personal-Use-Only"`, personal non-commercial use). For these assets, the non-commercial terms in their manifest or third-party notices apply independently of the framework code license—do not sell or use them commercially.
- **How pets are obtained, and other pets** — The dsh-pet repository’s `assets/` directory holds 12 pets in total: the npm package bundles 4 of them (`whale`, `whale-refined`, `ouo-neko`, and `blue-throated-bee-eater`) plus the whale ornament, while `miku` and `starry-doll` are distributed exclusively through the Workshop into `$DSH_HOME/pets/<id>/` and remaining pets follow the per-pet channels (Workshop or repository-only) in the package README’s built-in pet table. Per-pet authorship and licenses follow each `pet.json` and [THIRD_PARTY_NOTICES.md](https://github.com/zhu1090093659/dsh-pet/blob/main/THIRD_PARTY_NOTICES.md) (for example `blue-throated-bee-eater` is Apache-2.0, and both `long-niang` and `starry-doll` carry CC-BY-NC-SA-4.0 non-commercial terms); character IP rights embedded in artwork are distinct from frame-sequence or code licenses.

</details>

## Contributors

<!-- CONTRIBUTORS:START -->
<p align="center">
  <a href="https://github.com/zhu1090093659"><img src="https://github.com/zhu1090093659.png?size=64" width="48" height="48" alt="zhu1090093659" title="zhu1090093659" /></a>
  <a href="https://github.com/Aa728848"><img src="https://github.com/Aa728848.png?size=64" width="48" height="48" alt="Aa728848" title="Aa728848" /></a>
  <a href="https://github.com/stushansusu"><img src="https://github.com/stushansusu.png?size=64" width="48" height="48" alt="stushansusu" title="stushansusu" /></a>
  <a href="https://github.com/thinkmoon"><img src="https://github.com/thinkmoon.png?size=64" width="48" height="48" alt="thinkmoon" title="thinkmoon" /></a>
  <a href="https://github.com/sharkymew"><img src="https://github.com/sharkymew.png?size=64" width="48" height="48" alt="sharkymew" title="sharkymew" /></a>
  <a href="https://github.com/Nwflower"><img src="https://github.com/Nwflower.png?size=64" width="48" height="48" alt="Nwflower" title="Nwflower" /></a>
  <a href="https://github.com/Theater-ahyeon"><img src="https://github.com/Theater-ahyeon.png?size=64" width="48" height="48" alt="Theater-ahyeon" title="Theater-ahyeon" /></a>
  <a href="https://github.com/mkloveyy"><img src="https://github.com/mkloveyy.png?size=64" width="48" height="48" alt="mkloveyy" title="mkloveyy" /></a>
  <a href="https://github.com/Nath-Vikky"><img src="https://github.com/Nath-Vikky.png?size=64" width="48" height="48" alt="Nath-Vikky" title="Nath-Vikky" /></a>
  <a href="https://github.com/yezi4271"><img src="https://github.com/yezi4271.png?size=64" width="48" height="48" alt="yezi4271" title="yezi4271" /></a>
  <a href="https://github.com/whitelonng"><img src="https://github.com/whitelonng.png?size=64" width="48" height="48" alt="whitelonng" title="whitelonng" /></a>
  <a href="https://github.com/guomengjia618-dot"><img src="https://github.com/guomengjia618-dot.png?size=64" width="48" height="48" alt="guomengjia618-dot" title="guomengjia618-dot" /></a>
  <a href="https://github.com/Qiuner"><img src="https://github.com/Qiuner.png?size=64" width="48" height="48" alt="Qiuner" title="Qiuner" /></a>
  <a href="https://github.com/SnowNightt"><img src="https://github.com/SnowNightt.png?size=64" width="48" height="48" alt="SnowNightt" title="SnowNightt" /></a>
  <a href="https://github.com/suharvest"><img src="https://github.com/suharvest.png?size=64" width="48" height="48" alt="suharvest" title="suharvest" /></a>
  <a href="https://github.com/ch1bug"><img src="https://github.com/ch1bug.png?size=64" width="48" height="48" alt="ch1bug" title="ch1bug" /></a>
  <a href="https://github.com/chemmy-11"><img src="https://github.com/chemmy-11.png?size=64" width="48" height="48" alt="chemmy-11" title="chemmy-11" /></a>
  <a href="https://github.com/4evercool"><img src="https://github.com/4evercool.png?size=64" width="48" height="48" alt="4evercool" title="4evercool" /></a>
  <a href="https://github.com/Menghuan1918"><img src="https://github.com/Menghuan1918.png?size=64" width="48" height="48" alt="Menghuan1918" title="Menghuan1918" /></a>
  <a href="https://github.com/wingsky-1"><img src="https://github.com/wingsky-1.png?size=64" width="48" height="48" alt="wingsky-1" title="wingsky-1" /></a>
  <a href="https://github.com/JiewiW"><img src="https://github.com/JiewiW.png?size=64" width="48" height="48" alt="JiewiW" title="JiewiW" /></a>
  <a href="https://github.com/Qinling-Melon-Farmers"><img src="https://github.com/Qinling-Melon-Farmers.png?size=64" width="48" height="48" alt="Qinling-Melon-Farmers" title="Qinling-Melon-Farmers" /></a>
  <a href="https://github.com/PerryLink"><img src="https://github.com/PerryLink.png?size=64" width="48" height="48" alt="PerryLink" title="PerryLink" /></a>
  <a href="https://github.com/isdoge"><img src="https://github.com/isdoge.png?size=64" width="48" height="48" alt="isdoge" title="isdoge" /></a>
  <a href="https://github.com/Xeehho"><img src="https://github.com/Xeehho.png?size=64" width="48" height="48" alt="Xeehho" title="Xeehho" /></a>
  <a href="https://github.com/EricWang1358"><img src="https://github.com/EricWang1358.png?size=64" width="48" height="48" alt="EricWang1358" title="EricWang1358" /></a>
  <a href="https://github.com/skymecode"><img src="https://github.com/skymecode.png?size=64" width="48" height="48" alt="skymecode" title="skymecode" /></a>
  <a href="https://github.com/GreenLv"><img src="https://github.com/GreenLv.png?size=64" width="48" height="48" alt="GreenLv" title="GreenLv" /></a>
  <a href="https://github.com/oh-wang"><img src="https://github.com/oh-wang.png?size=64" width="48" height="48" alt="oh-wang" title="oh-wang" /></a>
  <a href="https://github.com/TiankunDai"><img src="https://github.com/TiankunDai.png?size=64" width="48" height="48" alt="TiankunDai" title="TiankunDai" /></a>
  <a href="https://github.com/Small-tailqwq"><img src="https://github.com/Small-tailqwq.png?size=64" width="48" height="48" alt="Small-tailqwq" title="Small-tailqwq" /></a>
  <a href="https://github.com/Grivn"><img src="https://github.com/Grivn.png?size=64" width="48" height="48" alt="Grivn" title="Grivn" /></a>
  <a href="https://github.com/ads4395-prog"><img src="https://github.com/ads4395-prog.png?size=64" width="48" height="48" alt="ads4395-prog" title="ads4395-prog" /></a>
  <a href="https://github.com/matriox1003"><img src="https://github.com/matriox1003.png?size=64" width="48" height="48" alt="matriox1003" title="matriox1003" /></a>
  <a href="https://github.com/spacexun2"><img src="https://github.com/spacexun2.png?size=64" width="48" height="48" alt="spacexun2" title="spacexun2" /></a>
  <a href="https://github.com/xiaoyuyu6420"><img src="https://github.com/xiaoyuyu6420.png?size=64" width="48" height="48" alt="xiaoyuyu6420" title="xiaoyuyu6420" /></a>
  <a href="https://github.com/z953218350"><img src="https://github.com/z953218350.png?size=64" width="48" height="48" alt="z953218350" title="z953218350" /></a>
  <a href="https://github.com/LittleDarkZero"><img src="https://github.com/LittleDarkZero.png?size=64" width="48" height="48" alt="LittleDarkZero" title="LittleDarkZero" /></a>
  <a href="https://github.com/taekchef"><img src="https://github.com/taekchef.png?size=64" width="48" height="48" alt="taekchef" title="taekchef" /></a>
  <a href="https://github.com/guo6x"><img src="https://github.com/guo6x.png?size=64" width="48" height="48" alt="guo6x" title="guo6x" /></a>
  <a href="https://github.com/YEYUbaka"><img src="https://github.com/YEYUbaka.png?size=64" width="48" height="48" alt="YEYUbaka" title="YEYUbaka" /></a>
  <a href="https://github.com/web-flow"><img src="https://github.com/web-flow.png?size=64" width="48" height="48" alt="web-flow" title="web-flow" /></a>
  <a href="https://github.com/DDDMUC"><img src="https://github.com/DDDMUC.png?size=64" width="48" height="48" alt="DDDMUC" title="DDDMUC" /></a>
  <a href="https://github.com/Abyss-Seeker"><img src="https://github.com/Abyss-Seeker.png?size=64" width="48" height="48" alt="Abyss-Seeker" title="Abyss-Seeker" /></a>
  <a href="https://github.com/JsonFish"><img src="https://github.com/JsonFish.png?size=64" width="48" height="48" alt="JsonFish" title="JsonFish" /></a>
  <a href="https://github.com/dickpy"><img src="https://github.com/dickpy.png?size=64" width="48" height="48" alt="dickpy" title="dickpy" /></a>
  <a href="https://github.com/suyicon"><img src="https://github.com/suyicon.png?size=64" width="48" height="48" alt="suyicon" title="suyicon" /></a>
  <a href="https://github.com/xohmai"><img src="https://github.com/xohmai.png?size=64" width="48" height="48" alt="xohmai" title="xohmai" /></a>
  <a href="https://github.com/online111111"><img src="https://github.com/online111111.png?size=64" width="48" height="48" alt="online111111" title="online111111" /></a>
  <a href="https://github.com/BlessedWithLuck1105"><img src="https://github.com/BlessedWithLuck1105.png?size=64" width="48" height="48" alt="BlessedWithLuck1105" title="BlessedWithLuck1105" /></a>
  <a href="https://github.com/Richard-Peng402"><img src="https://github.com/Richard-Peng402.png?size=64" width="48" height="48" alt="Richard-Peng402" title="Richard-Peng402" /></a>
  <a href="https://github.com/Zacklinkk"><img src="https://github.com/Zacklinkk.png?size=64" width="48" height="48" alt="Zacklinkk" title="Zacklinkk" /></a>
  <a href="https://github.com/bin-bash-dev"><img src="https://github.com/bin-bash-dev.png?size=64" width="48" height="48" alt="bin-bash-dev" title="bin-bash-dev" /></a>
  <a href="https://github.com/Noob-stupid"><img src="https://github.com/Noob-stupid.png?size=64" width="48" height="48" alt="Noob-stupid" title="Noob-stupid" /></a>
  <a href="https://github.com/weike-zhang"><img src="https://github.com/weike-zhang.png?size=64" width="48" height="48" alt="weike-zhang" title="weike-zhang" /></a>
  <a href="https://github.com/liiydong"><img src="https://github.com/liiydong.png?size=64" width="48" height="48" alt="liiydong" title="liiydong" /></a>
  <a href="https://github.com/logan0116"><img src="https://github.com/logan0116.png?size=64" width="48" height="48" alt="logan0116" title="logan0116" /></a>
  <a href="https://github.com/nicecx"><img src="https://github.com/nicecx.png?size=64" width="48" height="48" alt="nicecx" title="nicecx" /></a>
  <a href="https://github.com/nickkkkkk123123"><img src="https://github.com/nickkkkkk123123.png?size=64" width="48" height="48" alt="nickkkkkk123123" title="nickkkkkk123123" /></a>
  <a href="https://github.com/lpreterite"><img src="https://github.com/lpreterite.png?size=64" width="48" height="48" alt="lpreterite" title="lpreterite" /></a>
  <a href="https://github.com/Jamsharden"><img src="https://github.com/Jamsharden.png?size=64" width="48" height="48" alt="Jamsharden" title="Jamsharden" /></a>
  <a href="https://github.com/neystan"><img src="https://github.com/neystan.png?size=64" width="48" height="48" alt="neystan" title="neystan" /></a>
  <a href="https://github.com/qzhqzh"><img src="https://github.com/qzhqzh.png?size=64" width="48" height="48" alt="qzhqzh" title="qzhqzh" /></a>
  <a href="https://github.com/rainow"><img src="https://github.com/rainow.png?size=64" width="48" height="48" alt="rainow" title="rainow" /></a>
  <a href="https://github.com/rongxingda"><img src="https://github.com/rongxingda.png?size=64" width="48" height="48" alt="rongxingda" title="rongxingda" /></a>
  <a href="https://github.com/lemonmmice"><img src="https://github.com/lemonmmice.png?size=64" width="48" height="48" alt="lemonmmice" title="lemonmmice" /></a>
  <a href="https://github.com/kyrie204"><img src="https://github.com/kyrie204.png?size=64" width="48" height="48" alt="kyrie204" title="kyrie204" /></a>
  <a href="https://github.com/kop022"><img src="https://github.com/kop022.png?size=64" width="48" height="48" alt="kop022" title="kop022" /></a>
  <a href="https://github.com/wang-kaopu"><img src="https://github.com/wang-kaopu.png?size=64" width="48" height="48" alt="wang-kaopu" title="wang-kaopu" /></a>
  <a href="https://github.com/dongwenxiu83-web"><img src="https://github.com/dongwenxiu83-web.png?size=64" width="48" height="48" alt="dongwenxiu83-web" title="dongwenxiu83-web" /></a>
  <a href="https://github.com/heyizhiyuan"><img src="https://github.com/heyizhiyuan.png?size=64" width="48" height="48" alt="heyizhiyuan" title="heyizhiyuan" /></a>
  <a href="https://github.com/codesheep54433"><img src="https://github.com/codesheep54433.png?size=64" width="48" height="48" alt="codesheep54433" title="codesheep54433" /></a>
  <a href="https://github.com/Chimney"><img src="https://github.com/Chimney.png?size=64" width="48" height="48" alt="Chimney" title="Chimney" /></a>
  <a href="https://github.com/aleXela17"><img src="https://github.com/aleXela17.png?size=64" width="48" height="48" alt="aleXela17" title="aleXela17" /></a>
  <a href="https://github.com/viplocco"><img src="https://github.com/viplocco.png?size=64" width="48" height="48" alt="viplocco" title="viplocco" /></a>
  <a href="https://github.com/JAVA-LW"><img src="https://github.com/JAVA-LW.png?size=64" width="48" height="48" alt="JAVA-LW" title="JAVA-LW" /></a>
  <a href="https://github.com/AngleNaris"><img src="https://github.com/AngleNaris.png?size=64" width="48" height="48" alt="AngleNaris" title="AngleNaris" /></a>
  <a href="https://github.com/ShiroEirin"><img src="https://github.com/ShiroEirin.png?size=64" width="48" height="48" alt="ShiroEirin" title="ShiroEirin" /></a>
  <a href="https://github.com/zxkk97984-creator"><img src="https://github.com/zxkk97984-creator.png?size=64" width="48" height="48" alt="zxkk97984-creator" title="zxkk97984-creator" /></a>
  <a href="https://github.com/yiyueawa"><img src="https://github.com/yiyueawa.png?size=64" width="48" height="48" alt="yiyueawa" title="yiyueawa" /></a>
  <a href="https://github.com/wertyq111"><img src="https://github.com/wertyq111.png?size=64" width="48" height="48" alt="wertyq111" title="wertyq111" /></a>
  <a href="https://github.com/zbsph"><img src="https://github.com/zbsph.png?size=64" width="48" height="48" alt="zbsph" title="zbsph" /></a>
  <a href="https://github.com/yufengnigel"><img src="https://github.com/yufengnigel.png?size=64" width="48" height="48" alt="yufengnigel" title="yufengnigel" /></a>
  <a href="https://github.com/yongshuai0314"><img src="https://github.com/yongshuai0314.png?size=64" width="48" height="48" alt="yongshuai0314" title="yongshuai0314" /></a>
  <a href="https://github.com/yindf"><img src="https://github.com/yindf.png?size=64" width="48" height="48" alt="yindf" title="yindf" /></a>
  <a href="https://github.com/xiaobin"><img src="https://github.com/xiaobin.png?size=64" width="48" height="48" alt="xiaobin" title="xiaobin" /></a>
  <a href="https://github.com/wszhoho"><img src="https://github.com/wszhoho.png?size=64" width="48" height="48" alt="wszhoho" title="wszhoho" /></a>
  <a href="https://github.com/wsy222"><img src="https://github.com/wsy222.png?size=64" width="48" height="48" alt="wsy222" title="wsy222" /></a>
  <a href="https://github.com/wig123"><img src="https://github.com/wig123.png?size=64" width="48" height="48" alt="wig123" title="wig123" /></a>
  <a href="https://github.com/v833"><img src="https://github.com/v833.png?size=64" width="48" height="48" alt="v833" title="v833" /></a>
  <a href="https://github.com/user-A100"><img src="https://github.com/user-A100.png?size=64" width="48" height="48" alt="user-A100" title="user-A100" /></a>
  <a href="https://github.com/tr1v3r"><img src="https://github.com/tr1v3r.png?size=64" width="48" height="48" alt="tr1v3r" title="tr1v3r" /></a>
  <a href="https://github.com/starryrbs"><img src="https://github.com/starryrbs.png?size=64" width="48" height="48" alt="starryrbs" title="starryrbs" /></a>
  <a href="https://github.com/SnowCrescenter-tech"><img src="https://github.com/SnowCrescenter-tech.png?size=64" width="48" height="48" alt="SnowCrescenter-tech" title="SnowCrescenter-tech" /></a>
  <a href="https://github.com/slywalker2006"><img src="https://github.com/slywalker2006.png?size=64" width="48" height="48" alt="slywalker2006" title="slywalker2006" /></a>
  <a href="https://github.com/Sivan757"><img src="https://github.com/Sivan757.png?size=64" width="48" height="48" alt="Sivan757" title="Sivan757" /></a>
  <a href="https://github.com/sclass53"><img src="https://github.com/sclass53.png?size=64" width="48" height="48" alt="sclass53" title="sclass53" /></a>
  <a href="https://github.com/activeing123"><img src="https://github.com/activeing123.png?size=64" width="48" height="48" alt="activeing123" title="activeing123" /></a>
  <a href="https://github.com/QIU0826"><img src="https://github.com/QIU0826.png?size=64" width="48" height="48" alt="QIU0826" title="QIU0826" /></a>
  <a href="https://github.com/PcHeN0720"><img src="https://github.com/PcHeN0720.png?size=64" width="48" height="48" alt="PcHeN0720" title="PcHeN0720" /></a>
  <a href="https://github.com/OctKwong30"><img src="https://github.com/OctKwong30.png?size=64" width="48" height="48" alt="OctKwong30" title="OctKwong30" /></a>
  <a href="https://github.com/Moeblack"><img src="https://github.com/Moeblack.png?size=64" width="48" height="48" alt="Moeblack" title="Moeblack" /></a>
  <a href="https://github.com/Lem0nTea2002"><img src="https://github.com/Lem0nTea2002.png?size=64" width="48" height="48" alt="Lem0nTea2002" title="Lem0nTea2002" /></a>
  <a href="https://github.com/LHMQ878"><img src="https://github.com/LHMQ878.png?size=64" width="48" height="48" alt="LHMQ878" title="LHMQ878" /></a>
  <a href="https://github.com/jcaiagent7143-ui"><img src="https://github.com/jcaiagent7143-ui.png?size=64" width="48" height="48" alt="jcaiagent7143-ui" title="jcaiagent7143-ui" /></a>
  <a href="https://github.com/JUANWANG-BUAA"><img src="https://github.com/JUANWANG-BUAA.png?size=64" width="48" height="48" alt="JUANWANG-BUAA" title="JUANWANG-BUAA" /></a>
  <a href="https://github.com/Izgenlre"><img src="https://github.com/Izgenlre.png?size=64" width="48" height="48" alt="Izgenlre" title="Izgenlre" /></a>
  <a href="https://github.com/NuCl34R"><img src="https://github.com/NuCl34R.png?size=64" width="48" height="48" alt="NuCl34R" title="NuCl34R" /></a>
  <a href="https://github.com/HAN102300"><img src="https://github.com/HAN102300.png?size=64" width="48" height="48" alt="HAN102300" title="HAN102300" /></a>
  <a href="https://github.com/superman32432432"><img src="https://github.com/superman32432432.png?size=64" width="48" height="48" alt="superman32432432" title="superman32432432" /></a>
  <a href="https://github.com/FoolishWiser"><img src="https://github.com/FoolishWiser.png?size=64" width="48" height="48" alt="FoolishWiser" title="FoolishWiser" /></a>
  <a href="https://github.com/farobute"><img src="https://github.com/farobute.png?size=64" width="48" height="48" alt="farobute" title="farobute" /></a>
  <a href="https://github.com/DavidWanm"><img src="https://github.com/DavidWanm.png?size=64" width="48" height="48" alt="DavidWanm" title="DavidWanm" /></a>
  <a href="https://github.com/DamonKoy"><img src="https://github.com/DamonKoy.png?size=64" width="48" height="48" alt="DamonKoy" title="DamonKoy" /></a>
  <a href="https://github.com/aexachao"><img src="https://github.com/aexachao.png?size=64" width="48" height="48" alt="aexachao" title="aexachao" /></a>
  <a href="https://github.com/ch3n4y"><img src="https://github.com/ch3n4y.png?size=64" width="48" height="48" alt="ch3n4y" title="ch3n4y" /></a>
  <a href="https://github.com/Beverly621"><img src="https://github.com/Beverly621.png?size=64" width="48" height="48" alt="Beverly621" title="Beverly621" /></a>
  <a href="https://github.com/AmethystLuna"><img src="https://github.com/AmethystLuna.png?size=64" width="48" height="48" alt="AmethystLuna" title="AmethystLuna" /></a>
  <a href="https://github.com/AlfredChaos"><img src="https://github.com/AlfredChaos.png?size=64" width="48" height="48" alt="AlfredChaos" title="AlfredChaos" /></a>
  <a href="https://github.com/Aik358"><img src="https://github.com/Aik358.png?size=64" width="48" height="48" alt="Aik358" title="Aik358" /></a>
  <a href="https://github.com/Zhiyi-Zhao"><img src="https://github.com/Zhiyi-Zhao.png?size=64" width="48" height="48" alt="Zhiyi-Zhao" title="Zhiyi-Zhao" /></a>
  <a href="https://github.com/liaoyonghong"><img src="https://github.com/liaoyonghong.png?size=64" width="48" height="48" alt="liaoyonghong" title="liaoyonghong" /></a>
  <a href="https://github.com/YeqingTang"><img src="https://github.com/YeqingTang.png?size=64" width="48" height="48" alt="YeqingTang" title="YeqingTang" /></a>
  <a href="https://github.com/cncolder"><img src="https://github.com/cncolder.png?size=64" width="48" height="48" alt="cncolder" title="cncolder" /></a>
  <a href="https://github.com/great-man2096"><img src="https://github.com/great-man2096.png?size=64" width="48" height="48" alt="great-man2096" title="great-man2096" /></a>
  <a href="https://github.com/Starfie1d1272"><img src="https://github.com/Starfie1d1272.png?size=64" width="48" height="48" alt="Starfie1d1272" title="Starfie1d1272" /></a>
  <a href="https://github.com/WyxBUPT-22"><img src="https://github.com/WyxBUPT-22.png?size=64" width="48" height="48" alt="WyxBUPT-22" title="WyxBUPT-22" /></a>
  <a href="https://github.com/Wike-CHI"><img src="https://github.com/Wike-CHI.png?size=64" width="48" height="48" alt="Wike-CHI" title="Wike-CHI" /></a>
  <a href="https://github.com/CCMKCCMK"><img src="https://github.com/CCMKCCMK.png?size=64" width="48" height="48" alt="CCMKCCMK" title="CCMKCCMK" /></a>
  <a href="https://github.com/wanpan11"><img src="https://github.com/wanpan11.png?size=64" width="48" height="48" alt="wanpan11" title="wanpan11" /></a>
  <a href="https://github.com/Walvez"><img src="https://github.com/Walvez.png?size=64" width="48" height="48" alt="Walvez" title="Walvez" /></a>
  <a href="https://github.com/Volta-ln"><img src="https://github.com/Volta-ln.png?size=64" width="48" height="48" alt="Volta-ln" title="Volta-ln" /></a>
  <a href="https://github.com/UnusWhite"><img src="https://github.com/UnusWhite.png?size=64" width="48" height="48" alt="UnusWhite" title="UnusWhite" /></a>
  <a href="https://github.com/Ultroncn"><img src="https://github.com/Ultroncn.png?size=64" width="48" height="48" alt="Ultroncn" title="Ultroncn" /></a>
  <a href="https://github.com/Twelveeee"><img src="https://github.com/Twelveeee.png?size=64" width="48" height="48" alt="Twelveeee" title="Twelveeee" /></a>
  <a href="https://github.com/Tinger-X"><img src="https://github.com/Tinger-X.png?size=64" width="48" height="48" alt="Tinger-X" title="Tinger-X" /></a>
  <a href="https://github.com/mrSutivu"><img src="https://github.com/mrSutivu.png?size=64" width="48" height="48" alt="mrSutivu" title="mrSutivu" /></a>
  <a href="https://github.com/Signalight"><img src="https://github.com/Signalight.png?size=64" width="48" height="48" alt="Signalight" title="Signalight" /></a>
  <a href="https://github.com/Scotlight"><img src="https://github.com/Scotlight.png?size=64" width="48" height="48" alt="Scotlight" title="Scotlight" /></a>
  <a href="https://github.com/NikolaFC"><img src="https://github.com/NikolaFC.png?size=64" width="48" height="48" alt="NikolaFC" title="NikolaFC" /></a>
  <a href="https://github.com/RINGOLINK"><img src="https://github.com/RINGOLINK.png?size=64" width="48" height="48" alt="RINGOLINK" title="RINGOLINK" /></a>
</p>
<p align="center">
  <sub><a href="https://github.com/zhu1090093659/dsh-web/graphs/contributors">View all contributors</a></sub>
</p>
<!-- CONTRIBUTORS:END -->

<div align="center">

**If you like it, give us a star.**

[Report Bug](https://github.com/zhu1090093659/dsh-web/issues) · [Request Feature](https://github.com/zhu1090093659/dsh-web/issues) · [View Releases](https://github.com/zhu1090093659/dsh-web/releases)

</div>
