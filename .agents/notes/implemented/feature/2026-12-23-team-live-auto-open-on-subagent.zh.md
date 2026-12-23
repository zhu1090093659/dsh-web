# Agent Note: 子代理启动时自动打开「小队现场」

Status: implemented

## Problem

「小队现场」（`team-live.tsx`）已经能和小队整队运行一起列出当前对话的子代理（见 [Show conversation subagents in the Squad live sidebar tab](2026-12-22-team-live-subagent-runs.md)），但普通对话里 `subagent` 子代理开始干活时，用户仍得自己找到并点开右侧栏页签才能看到。不同用户对后台面板是否允许自动弹出接受度不同，而「只要还有子代理在跑就反复打开」又会和用户主动关闭或折叠面板的行为打架。

## Decision

宿主 `Config` 新增 `autoOpenTeamLive`（`z.boolean().default(true).volatile()`）：默认开启让自动弹出开箱即用，volatile 保证拨动开关不重载插件行。`AgentsSettingsCard` 在「Web 扩展 → Web 插件」现有卡片的 `announceToAgent` 旁渲染第二个 `BooleanField`，经同一个 `bindSettingsForm` 条目表单（`dsh-agents` 命名空间 / `web-ui-agents` 聚合行）绑定，使卡片写入与运行中的监听器共享同一份 `ConfigForm<AgentsSettings>`。

`createAutoOpenTeamLiveController`（`src/client/auto-open-team-live.ts`）在 `ctx.inject(['sidebarRightTabs'])` 与 `inner.inject(['sidebarRight', 'sessions'])` 下的 `scope.effect` 内启动，确保只在「小队现场」页类型已注册时运行并在卸载时清理。它订阅 `sessions.list`、可选的 `uiSession.sessionStatus` 与 `sidebarRight.mounted`：

- 运行集合遵循官方 `ui-subagent` 判定（`statuses.get(id)?.running ?? summary.running`），遍历复用 `collectSubagentRows` 的先序防环并排除 `external` 与迁移分支。上升沿定义为「当前运行集合里有、上一次运行集合里没有」的子代理 id（新子代理启动，或可续接子代理开启新回合）。
- 只跟踪当前屏幕会话（`sidebarRight.mounted.getSnapshot()`）。切换会话、首次挂载以及缺失 `subagentCatalog` 首次到达时只记录基线（冷目录按会话去重请求一次 `refreshProjections`，上限 64 个）。已加载的空目录（`subagentCatalog: []`）视为已知，因此之后第一个真正启动的子代理仍会触发。即使开关关闭或配置未就绪，基线也持续更新，所以运行中途开开关或配置加载完成都不会补弹旧运行。
- 配置就绪状态显式区分：绑定的表单处于 `loading` 且 `value` 未到时 `resolveAutoOpenEnabled` 返回 `undefined`，避免已存 `false` 的用户被默认 `true` 抢弹。就绪后（或在老宿主 `unavailable` 时）依次读 `value.autoOpenTeamLive`、`base.autoOpenTeamLive`，再回退 `true`；部署无设置面时回退 `true`。
- 每次合格的上升沿合并调度一个 `setTimeout(..., 0)`（切换会话与 dispose 时清除）。延迟执行前复查开关开启、`mounted` 仍是该会话、至少一个触发子代理仍在运行、且「小队现场」当前未显示。
- 可见性与展开使用公开 `sidebarRight` 方法：当 `isExpanded()`（若存在）为真且 `active()?.kind === TEAM_LIVE_KIND` 时视为已显示。否则若 `tabsIn(sessionId)` 已有 `TEAM_LIVE_KIND` 页签，先 `focus(existing.id)`，并仅在 `isExpanded() === false` 时再调 `openTabIn`（`focus` 已把 `activePaneId` 指到已有 dock 页签所在面板，随后的 `openTabIn` 用纯 store 操作展开折叠右栏并聚焦该页，不会跨分栏制造重复页签）。新页面经 `openTabIn(sessionId, TEAM_LIVE_KIND)` 打开。官方控制器里 `focus` 与 `openTabIn` 都不移动 DOM 键盘焦点，因此输入框打字焦点不丢。

文案提供 `zh`/`en`，`ru` 在 `dsh-i18n` 镜像（`settings.autoOpenTeamLive` 与 `settings.autoOpenTeamLiveHint`）。

## Alternatives considered

只要还有子代理运行就在每次 `sessions.list` 通知时打开「小队现场」被否决：用户主动关闭或折叠面板后会立刻被同一子代理的流式更新重新顶开。改用运行 id 集合差集并在「小队现场」已激活时不动作，既尊重用户操作又能响应可续接子代理的下一回合。

从宿主 `subagent` 工具执行或 `agent/created` 事件推送触发被否决：这会新增线上路由并重复维护会话身份映射，而 `sessions.list` 加 `uiSession.sessionStatus` 已经把目录成员与实时运行状态推给拥有右侧栏的客户端。

不做 `tabsIn`/`focus` 检查直接调 `openTabIn(sessionId, TEAM_LIVE_KIND)` 被否决：官方 page 类型按面板唯一而非按整个右栏唯一，已在第二个分栏或浮窗打开的「小队现场」会在当前活动 dock 面板再开出一个重复页签。

把开关默认设为 `false` 被否决：用户明确要求子代理运行时弹出小队界面，在现有插件卡上提供一个显眼的关闭开关是直达该行为的最小路径。

## Consequences

对话里的子代理一开始干活，用户就能看到「小队现场」自动弹出；此后用户关闭或折叠它不会被同一子代理的流式更新推翻，切到已有运行中子代理的会话也不会被突然打扰。独立挂载（`dsh-agents`）与聚合挂载（`web-ui-agents`）都能生效，因为监听器读的正是卡片写入的同一份 `ConfigForm`。测试位于 `packages/dsh-agents/tests/auto-open-team-live.spec.ts` 与 `client-settings-card.spec.tsx`，`pbt-agents-guards-wave.spec.ts` 的配置属性模型覆盖了新增 volatile 默认值。
