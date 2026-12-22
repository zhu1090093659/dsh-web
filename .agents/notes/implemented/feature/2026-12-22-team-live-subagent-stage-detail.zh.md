# Agent Note: 在面板内打开子代理阶段性文本详情

Status: implemented

## Problem

「小队现场」中的普通子代理行点击后会跳转到子会话并关闭右侧栏，不像小队成员行那样在面板内展开详情。第一版面内详情把每次工具调用的原始参数与输出、Mandate 头和宿主提示文本一起列出，淹没了用户在观察子代理时真正想看的阶段性文本。在未启用可选 `dsh-pet` 服务时，子代理行也只能回退到纯色首字方块。

## Decision

本条部分取代 [Show conversation subagents in the Squad live sidebar tab](2026-12-22-team-live-subagent-runs.md) 中的点击跳转决策；目录遍历、`subagents` 快照去重与有上限的 `refreshProjections` 保持不变。点击非外部子代理卡片现在设置 `selectedSubagentId` 并在面板内渲染 `SubagentDetailView`，不再调用 `openSession`（`external` 行仍不可点击）。详情内保留显式的「打开完整会话」按钮（`faces.openSession(row.id)`）和返回子代理列表的返回按钮。

`SubagentDetailView` 通过桥接在 `SessionFaces.subagentSessions` 上的 `SubagentSessionRetainer` 读取会话流（`session-faces.ts` 桥接自 `ctx.sessions.retain`）。详情挂载期间按持久 `SubagentAddress` 保留会话（`parentSessionId` 取 `row.parentId ?? leadSessionId`，`childSessionId` 取 `row.id`，模式取目录的 `one-shot`/`continuable`/`unknown`，绝不为 `external`），引用来源标记为 `agentsTeamLive`、连接保持默认开启，同时订阅 `binding.eventSource` 与 `binding.session`；组件卸载或返回列表时释放引用并退订。

`subagent-history.ts` 将事件窗口折叠为纯阶段性文本：`user/message` 指令（`user` 或 `agent-message` 来源，过滤 result-delivery guidance 文本块、剥离 `Agent ... sent a message:` 前缀、`dsh-mandate-v2` 代码块与 `Role:` 行）、`progress_update` 工具消息（有标题时格式为 `title: message`）、`assistant/message` 的文本块（排除 `reasoning` 块）、按 attempt 合并的 `assistant/live-chunk` 流式文本分片，以及 `turn/end` 的错误或中止提示。普通工具调用与结果不生成时间线条目；仍在执行的普通工具名只作为 `runningToolName` 在 `session.running` 为真时出现在顶部当前动作标题中。历史分页在 `hasMore` 为真时调用 `session.loadOlder()`。

子代理卡片复用 `MemberAvatar`，当 `dsh-pet` 提供 `/api/pet/pets` 时经 `assignPetPortraits` 分配宠物头像；无宠物头像时渲染带色调描边的 `BotGlyph` 兜底图标而非首字字母，并配汇总计数卡与状态胶囊。文案提供 `zh`/`en` 并在 `dsh-i18n` 提供 `ru`。

## Alternatives considered

继续用 `faces.openSession(row.id)` 直接跳转会话被用户反馈再次否决：它会替换 Lead 主会话并关闭右侧栏，无法像小队成员那样在对话旁查看过程。

在面板内时间线列出每次工具调用与结果在真机查看后被用户反馈否决：用户要看的是阶段性进展文本，而不是逐工具的原始参数与输出。只保留 `assistant/message` 文本也不够，因为部分路由上的模型主要通过 `progress_update` 调用和普通文本回合汇报阶段结论。

用 `dsh-claude-style` 的 mascot 包填补缺失宠物被拒绝：`dsh-pet` 只是可选提供方，mascot 包内部属于另一个插件，无宠物时的呈现由带样式的机器人图标兜底承担。

## Consequences

用户可以在 Lead 对话旁实时观察运行中子代理的阶段性文本，不丢失侧栏上下文、不跳走会话；离开详情即停止其历史流订阅。打开完整会话成为显式的次级动作。测试位于 `packages/dsh-agents/tests/subagent-history.spec.ts` 与 `packages/dsh-agents/tests/team-live-subagents.spec.tsx`。
