# Agent Note: dsh-usage 的订阅中枢额度桥接

Status: implemented

## Problem

dsh-usage 此前只把 `@eddyskywalker/dsh-chatgpt-subscription` 的一条线路（`kimi-code`）通过浏览器读取 `/kimi-code/api/status` 合并进「额度」区，而对方注册的其它线路在宿主概览里都保持 `supported: false` 与 `credential: none`，因为它们的凭据与账号池归订阅插件管理，不在 `llm-pi-ai` 凭据记录中。对方其实已为许多线路提供同源公开状态接口来规范化真实套餐额度或钱包数据；仅针对 Kimi 的单一合并函数既不能发现其它线路，也不能区分真实额度与缓存命中率、约束手动刷新或避免给已停用/未登录线路冒出空卡片。

## Decision

浏览器半区把既有的同源额度合并从 Kimi Code 一条扩展为由 Hub 门控的桥接（`src/core/subscription-hub.ts` 与 `src/client/subscription-hub.ts`），覆盖对方 20 条上游或控制面读数代表套餐额度/钱包余额的线路。宿主 token 台账、凭据探测与当前路由归属保持不变；桥接只替换宿主概览中已存在的 `ProviderSnapshotView` 条目的额度字段（`src/client/index.ts` 用它在 `overview()` 与 `refresh()` 外包一层）。

- **Hub 门控**：读取任何单线路状态前，桥接先以 8 秒超时请求 `GET /api/dsh-chatgpt-subscription/hub/overview`。插件未安装、非 2xx 或信封非法时原样返回原概览，并为自动轮询设置 5 分钟负缓存冷却（手动刷新不受负缓存冷却限制）。候选进一步限制为宿主概览中已有的路由、Hub 中 `enabled !== false` 且（`authenticated === true` 或 `accountCount > 0`）的条目，外加各解析器自身的凭据判断；没有候选路由时不发出任何桥接请求。
- **读取与刷新路径**：自动概览轮询调用各线路状态读取（Kimi `/status`、Claude `/status`、GLM `/status`、Step `/status`、Qoder `/status`、Command Code `/status`、WorkBuddy `/status`、Cline Pass `/status`、OpenDesign `/status`、RelayOne `/status`、OpenCode Go `/status`、Copilot `/status`、Grok `/status`、CodeArts `/status`、AWS Quick `/status`，以及 MiniMax 非强制的 `GET /quota` 缓存路径）。手动刷新按钮触发对应线路的强制刷新路由（`POST` 带 `{}` 请求体，Grok 除外为 `GET /quota`）：动作响应本身已带状态载荷（含 `{ usage, status }` 形态）时直接复用，否则重读 `statusPath`；Codex 15 秒配额节流失败时容忍并回退 `GET /api/dsh-chatgpt-subscription/status`。Grok 刷新把 `/grok/api/quota` 返回的 `GrokQuotaDto` 覆盖在缓存状态上合并。
- **有界工作与缓存安全**：线路任务经 4 路 worker 池执行，单请求 20 秒超时。Cline Pass、OpenDesign、OpenCode Go 的预热 POST 只在缓存用量/窗口为空时运行，在 5 分钟冷却判断之前先做在途 Promise 去重。火山方舟、腾讯 TokenHub、阿里云百炼的控制面 `/quota` 只在 `accessKeyConfigured`/`secretKeyConfigured`（百炼另要求 `quotaReadable !== false`）允许时读取，使用 5 分钟客户端 TTL 缓存并在 TTL 判断之前做在途单飞去重，瞬时失败回落旧缓存。所有请求带 `credentials: 'same-origin'`，利用浏览器登录态满足宿主认证与 POST 同源守卫，不把令牌交给页面脚本。
- **归一化为已用百分比窗口**：每个 `PlanWindowView.percent` 都是 `[0, 100]` 的已用占比（`100 - remainingPercent` 或 `used/total` 换算在解析器内部完成）。`5h`、`week`、`month`、`<n>_hour`、`<n>_day` 键复用 `dsh-usage` 既有本地化标签；非标准窗口保留来源标签（Claude `seven_day_sonnet` 与普通周窗口区分，多 Codex 桶和多 AWS Quick 通道用组合名）。数字重置时间戳把 Unix 秒（<1e11）或毫秒统一转成 ISO 字符串。Kimi 加油包 `extraUsage` 分值余额换算为对应币种的 `balance`，OpenDesign 的 `balanceUsd` 去掉前导 `$` 后作为 USD 余额，RelayOne 用 `totalAvailable / quotaPerUnit` 换算美元；`QuotaSection.balanceSource` 把 OAuth 钱包余额标为「登录账户」而非「API 凭据」。

## Coverage and exclusions

支持的 `providerId` 路由：`codex-chatgpt`、`claude-subscription`、`kimi-code`、`minimax-code`、`command-code`、`glm-coding-plan`、`step-code`、`cline-pass`、`qoder`、`opendesign`、`workbuddy-subscription`、`relayone`、`opencode-go`（订阅池对所属线路的路由优先于宿主直连探测结果）、`volcengine-ark`（需 AccessKey）、`tencent-tokenhub`（需 SecretKey，企业控制面）、`alibaba-token-plan`（需 AccessKey 且部署可读）、`copilot`（来自权益快照的实测 `account.quota.windows`）、`grok`（仅订阅积分百分比）、`codearts` 与 `aws-quick`（`quota.session`/`quota.monthly` 池剩余百分比）。

排除的线路绝不拿本机缓存命中率或单次请求 token 数伪造套餐条：`antigravity-acp`（官方服务端不公布剩余额度）、`qianwen-token-plan`、`qianfan-token-plan`、`longcat`、`xiaomi-mimo`、`opencode-zen`、`vercel-token-pass`、`sub2api`、`chatgpt-api`、`claude-api` 与 `composio`（本桥接不消费的订阅额度面）。RelayOne 无限令牌快照和 API Key 模式的 Grok 同样跳过，不显示为 0% 进度条或假的空套餐错误。

本桥接扩展了 [Usage statistics plugin](2026-08-29-usage-statistics-plugin.md) 中浏览器集成的段落；宿主 API Key 探测家族仍归该笔记与 `src/core/adapters.ts` 所有。

## Testing

`packages/dsh-usage/tests/subscription-hub.spec.ts` 覆盖全部 20 个归一化器（窗口百分比方向、桶标签、秒/毫秒/ISO 重置时间换算、钱包余额、API Key 模式排除）与桥接编排（无候选路由零请求、Hub 失败冷却、停用/未登录过滤、手动刷新省去冗余预读、Codex 429 回退、无 AccessKey 时不调控制面接口、5 分钟控制面 TTL 缓存、基于 deferred Promise 的在途单飞、OpenDesign 预热节流与 Grok 新额度优先）。`src/client/kimi-code.ts` 的兼容包装让既有 `kimi-code.spec.ts` 断言继续通过。

## Alternatives considered

- **宿主半区 `usage-service` 通过本机回环 HTTP 调对方路由**：否决，因为 `ctx.webServer.register` 路由默认受宿主认证保护（在 0.4.x 上不带登录态的回环请求返回 HTTP 401），而浏览器同源请求天然携带登录态并满足 `POST` 刷新的 `Origin + Host` 校验。
- **在宿主侧为每条订阅线路各写一套上游直连适配器**：否决，因为 OAuth 续期、账号池选择、代理设置与非公开接口请求头都属于订阅插件；在 `dsh-usage` 重复实现会双重保管凭据并绕开对方按账号轮换状态。
- **直接照搬对方 11 项 `widget-board` 注册表或 27 项 `SESSION_QUOTA_ADAPTERS`**：否决，因为小组件注册表漏掉了多条真实额度线路（WorkBuddy、RelayOne、Grok、CodeArts、Copilot、单 Key 套餐、AWS Quick），而 `session-quota` 又给没有剩余额度接口的线路画缓存命中率；这 20 条清单与 Hub `enabled` 过滤已逐条对照对方路由表与 `docs/providers.md` 核实。
- **在 `dsh-usage` 中直接 import `@eddyskywalker/dsh-chatgpt-subscription` 模块**：否决，以保持包边界干净（跨插件协作走公开同源 HTTP 契约，不把对方源码变成构建或 profile 依赖）。

## Consequences

- 已启用且已登录、具有真实额度面的订阅线路（含 Kimi 加油包余额以及 Qoder 等线路）会出现在「额度」区与侧栏速览卡中，`dsh-usage` 无需持有它们的 OAuth 令牌。
- 安装订阅插件的用户在自动轮询时每条已启用支持线路最多多一次同源请求（冷缓存需预热时两次），同时在飞最多 4 个；未安装插件的用户在概览轮询期间每 5 分钟最多产生一次 Hub 探测。
- 读取公开状态路由会触发对方部分线路自带的单飞后台缓存预热（GLM、Qoder、Step、Kimi、Claude），这些预热仍由对方内部按 TTL 与单飞节流。
- 已停用线路、未配 AccessKey 的控制面套餐和上游无额度接口的线路有意不进入「额度」卡片，符合「只显示已配置提供方」的展示规则。
