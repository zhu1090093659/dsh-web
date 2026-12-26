# dsh-usage · Token Usage Breakdown, API Balance & Cost Monitor for DeepSeek Harness (DSH)

English | [中文](README.zh.md)

<p align="center">
  <img src="https://img.shields.io/npm/v/@linxin666/dsh-usage?style=flat-square" alt="Version">
  &nbsp;
  <img src="https://img.shields.io/badge/DSH-%3E%3D0.4.0--alpha.2-4c6ef5?style=flat-square&amp;labelColor=454a54" alt="DSH">
  &nbsp;
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="License">
</p>

<p align="center">
  <strong>Token Usage Breakdown, Multi-Provider Balance & Cost Monitor for DeepSeek Harness (DSH)</strong><br>
  <em>Daily Token Analytics · Provider API Balance · Subscription Quotas · Peak/Off-Peak Costing · Token Bank</em>
</p>

A dedicated token usage and cost monitoring plugin for DeepSeek Harness (DSH) Web GUI and official desktop client: multi-provider balances, coding subscription quota tracking, live token accounting ledgers, and a compact quick-glance card above settings in the sidebar.

## What it does

The plugin runs a host-side service and a Usage page under Settings → Web Extensions (or a standalone first-level 使用统计 section when that parent is absent):

- **Usage tab (用量)**: today's token totals per bucket (input / output / cache read / cache write, disjoint as the provider reports them) with per-provider and per-model breakdown, the last 30 days as horizontal bars for provider and model usage (the top 5 providers by usage render by default and the current provider is also kept when outside that set; clicking a provider row expands or collapses its model breakdown, and a Show all button reveals the remaining providers), and the balance of every configured provider (one row per adapter family: a dormant catalog alias shadowed by the family's live route no longer renders its own balance row). A **day picker** switches that card to any retained day that recorded usage (today first, then the other days newest first) and the card then shows that day's own totals, provider rows, and estimated spend; the peak/off-peak line stays on today because it describes the pricing window now. The ledger folds live `session/event` streams (`request/header` route attribution plus `assistant/message` usage) into `$DSH_HOME/dsh-usage/usage-ledger.json` with day-based retention, so past days survive restarts; counting starts when the plugin is first enabled. The settings panel refreshes overview data once per minute only while it is in the viewport and the page is visible. For the official DeepSeek family the tab also shows the current peak/off-peak pricing period (Beijing weekdays 09:00-12:00 and 14:00-18:00 are peak, billed at double) and today's estimated spend in CNY; that line is toned by the current clock — red while peak, green while off-peak — and always carries the word plus a dot, so colour is never the only signal.
- **Plans tab (个人套餐)**: coding-plan quota windows for every configured provider that exposes one — used percent and reset time per window (Kimi For Coding 5h/week, Kimi Code 5-hour/membership-month/Kimi-Code-month subscription windows, GLM Coding Plan 5h/week/month, OpenCode Go rolling/weekly/monthly, MiniMax 5h/week, Codex / ChatGPT subscription 5h/week). Providers without a real plan or subscription (DeepSeek, ZenMux, Moonshot, OpenRouter, SiliconFlow) never appear on this tab; their balance shows on the usage tab instead.
- **Token Bank tab (Token 银行)**: the whale-yuan voucher (鲸元券) minted from every provider's ledger usage at an anti-inflation exchange rate of 1,000,000 tokens per whale yuan: the DeepSeek official family (the `deepseek` catalog alias, the live `deepseek-official` route and the signed-in `deepseek-account` route) counts its tokens and calls beside every subscription and relay route. The tab sums those retained-ledger totals, stamps the minted face value onto the banknote artwork with a serial line carrying the minting window, and offers a save-image button plus a native share button when the browser supports sharing files. The spend line stays official-family only: it shows the real CNY total observed from the official balance once available — balance decreases accrue as spend, top-ups never count — and falls back to the fold-time estimate before the first observation, because subscription and relay routes ship no price book. The minted total prefers the host's whole-ledger aggregate and falls back to the last 30 days on an older host; with no usage at all the tab shows its empty state. A day picker mints the note from one picked day instead of the whole retention window (the observed-spend line, which accrues from the first balance reading, is whole-window only and falls back to that day's fold-time estimate on a single day). The on-note text is locale-neutral (digits, latin captions, ISO dates) and the export is rendered locally in the browser.
- **Sponsor banner**: a ModelGo banner with a sponsor label sits at the top of the page above the provider and refresh row and is shared across all three tabs. The market-controlled campaign switch and start/end timestamps govern visibility: the banner stays visible throughout an active campaign and hides while the plugin is disabled, outside the campaign window, or when the remote configuration cannot be fetched or validated.
- **Sidebar foot card**: a compact glance seated above the sidebar's Settings row — today's estimated spend as the headline (estimated from DeepSeek official routes only; today's tokens across every provider when nothing priced is recorded yet), the all-provider tokens/calls line with the calls count compacted like the tokens count, and the active provider's balance (the top spender, else the current session route; the other balances fold into +N with the full list in the hover title). The expanded headline names itself as an estimate and both lines carry hover hints naming their scope. The whole card is one button that opens the usage settings section, so detail stays in one place, and the corner chevron folds it into a one-line strip (the spending provider's name, the peak marker, the label, and the headline value), a choice persisted across reloads. The host compares the installed family version with the npm `latest` release of `@linxin666/dsh-web-all` every hour; a strictly newer release adds one update line at the top of the card linking to the release notes in both expanded and collapsed states, while current and failed states show no reminder. When today's spend runs on the official DeepSeek route the card marks the pricing clock for the current date and hour (weekends and Chinese public holidays are off-peak for the whole day, so the red state only ever appears inside a weekday peak window): a red dot with 高峰 (peak) or a green dot with 空闲 (off-peak), plus a line naming when the current period ends or when peak returns in the expanded state; a card for any other provider never carries the marker. The trailing updated stamp reads just now or N min ago inside the first hour and the clock time after that, with the full timestamp on hover, and stays right-aligned with or without a peak row. It refreshes at a relaxed five-minute cadence only while the card is in the viewport and the page is visible; it hides in the collapsed 56 px rail and disappears while the plugin is disabled.
- **Host budget spend service (`dshUsage`)**: besides the HTTP overview routes, the host publishes an in-process Cordis service `dshUsage` (`ctx.provide`, exported name `DSH_USAGE_SERVICE`). It offers `spendSince(sinceMs)` returning `{ costCny, tokens, calls }` summed from folded usage samples since that timestamp, and `onSpend(listener)` push notifications for each folded sample (no polling needed by consumers). Samples are kept in a bounded ring (at most 8,192 entries and 7 days) persisted to `$DSH_HOME/dsh-usage/spend-events.json` on the same debounced atomic flush and loaded on start. When the row is disabled, restarting or stopped, `spendSince` returns `undefined` (unmeasured, never a fake zero) while `onSpend` subscriptions survive re-enable through the bridge. `dsh-agents` formation operations use this face for budget pause and user questions.
- Probes run entirely host-side on a poll cycle (default 60 s, manual refresh button); official DeepSeek probes prefer `ctx.deepseekAuth.authorize(...)` on DSH 0.2.3-alpha.2+, and API keys for other routes are resolved through the harness credential seam (`llm-pi-ai` records, `apiKeyEnv` references) and never reach the browser.

Supported balance endpoints: DeepSeek (the official live route `deepseek-official` and the catalog alias `deepseek` both resolve), Moonshot (CN/international), OpenRouter, SiliconFlow (CN/international), ZenMux. Supported plan endpoints: Kimi For Coding, Kimi Code (the optional subscription plugin's authenticated same-origin status route supplies its public quota DTO without exposing credentials), GLM Coding Plan (CN via open.bigmodel.cn, international via api.z.ai — the `zai` route the pi-ai catalog registers, plus the `zai-coding` / `zai-coding-cn` aliases; 5-hour, weekly and monthly windows, token-metered and credit-metered plans), OpenCode Go, MiniMax, Codex / ChatGPT subscription (OAuth access token from the pi-ai grant; a stale token shows an error until the harness next refreshes it). Providers without a programmatic endpoint (Qwen token plans, OpenCode Zen PAYG, Anthropic, OpenAI) are listed without facts.

### Spend estimate scope

Today's spend is an estimate priced at fold time from the published DeepSeek peak/off-peak price book (CNY per million tokens; peak = the windows above, off-peak half of peak). The rows in force are `deepseek-flash` (DeepSeek-V4.1-Flash) and `deepseek-v4-pro`: the retired flash ids (`deepseek-v4-flash`, `deepseek-v4-flash-vision-exp`) bill the flash row, and `deepseek-v4-pro` moves to that row once DeepSeek routes the id to V4.1-Flash on 2026-09-14 12:00 Beijing.

It covers the official DeepSeek routes only — relay traffic billed elsewhere (ZenMux, SiliconFlow, ...) stays unpriced — and unknown DeepSeek model ids take the flash-class row. For the `dshUsage` budget face this means `costCny` is non-zero only on priced official DeepSeek routes while `tokens` and `calls` count every route that emits usage events; callers that budget non-DeepSeek traffic should cap tokens. Buckets recorded before a price change keep the old pricing, so a price-book update is reflected from the moment it ships, not retroactively.

The published rule bills a Chinese public holiday entirely off-peak even on a Monday-Friday, and bills an adjusted workday falling on a Saturday or Sunday off-peak too. Weekends are therefore already off-peak by construction, and this package ships the State Council holiday table (`src/core/holidays.ts`, 2020 through 2026, taken from the MIT-licensed [chinese-holidays-node](https://github.com/bastengao/chinese-holidays-node) yearly data with only its `holiday` entries), so a public-holiday weekday is estimated at the off-peak row instead of reading up to about twice the real spend. A year the table does not cover (later than 2026) falls back to the published windows, which reads high rather than low — the safer direction to be wrong in.

## Install

Requires DSH 0.4.0-alpha.2 or later: the plugin is developed against the 0.4.0-alpha.2 DSH cohort (its settings page is the Host-generated page of the plugin's own Config schema) and its `@deepseek-ai/*` runtime imports are provided by the host itself.

In your profile (e.g. `~/.dsh/profiles/web`):

```bash
pnpm add @linxin666/dsh-usage
```

and insert into `cordis.patch.yml` (or use the bundle patch):

```yaml
- insert:
    - id: usage
      name: '@linxin666/dsh-usage'
```

Restart `dsh web` for the host half; the client half applies on refresh. A full family install opens `Settings -> Web Extensions -> Usage`; a standalone install keeps `Settings -> Usage Statistics`.

## Security model

- The four `/api/dsh-usage/*` routes are self-fenced: loopback requests and connections admitted by the official Host `connection.admit` service (including official Remote login) are allowed. Cross-site requests and non-loopback requests without an admitted connection stay refused; the retired `dsh-remote-web-ui` pairing service grants no access.
- The partner banner renders a logo bundled into the client bundle (the settings page issues no third-party image request) and opens every promotion link in a new tab with `rel="noopener noreferrer sponsored"` (the target receives no Referer header). Only the host fetches the fixed market campaign JSON; the browser uses the same-origin plugin route, and the remote configuration cannot inject creative copy, links, or markup.
- The `dshUsage` budget face registers no HTTP route and exposes no credentials or provider keys: in-process subscribers receive only per-sample `{ at, costCny, tokens, calls }` aggregates and timestamp sums. Consumers must treat `spendSince(...) === undefined` as unmeasurable (fail open or surface a warning) rather than zero spend, and budget gating in consumers cannot bound unrelated tools or sessions.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch; off = no listeners, no probes, no routes |
| `pollIntervalSec` | `60` | Provider probe cycle (30-3600 s; a change reloads the plugin row) |
| `retainDays` | `180` | Ledger retention in local days (7-730) |

## Known limitations

- Usage counting starts when the plugin is first enabled; historical sessions are not backfilled.
- OAuth-based routes (for example qwen OAuth grants) are detected as such but not probed; the plugin does not spend third-party OAuth budgets.
- A failed probe keeps the previous fact visible and reports the error line; providers may rate-limit aggressive polling.
- The voucher's face value covers the ledger's retention window (`retainDays`): pruned days drop out of both the trend chart and the note.
- The day pickers list only days the ledger recorded usage on: a day without usage is never offered, and a day pruned by retention leaves an empty or zeroed card rather than a different one.
- The real-spend watch starts at the first official balance observation: earlier consumption is not backfilled, and only observed balance decreases accrue (a balance rise is a top-up and never counts).
- Version 0.4.34 contains the sponsor banner but has no remote campaign reader: it ignores both the market `enabled` switch and the campaign `endsAt`. It must be upgraded to a release that explicitly includes market-controlled campaign support before either mechanism can stop the banner.
- `spend-events.json` keeps at most 8,192 samples and 7 days; `spendSince` sums only retained samples, so budgets over longer windows or high-volume spans beyond the ring under-count. The file flushes on the 3 s debounce and on stop after the initial persisted load has completed, and is never written before that load finishes.
