# Agent Note: 在「小队现场」侧栏页展示当前对话的子代理

Status: implemented

## Problem

「小队现场」右侧栏页签（`team-live.tsx`）此前只渲染从智能体页面发起的整队运行。普通对话通过 `subagent` 工具启动子代理后，即使官方会话面板浮层已经在「子智能体」下列出运行中的子代理，侧栏页签仍显示空态（「这里还没有小队运行」），用户无法在右侧栏观察或打开这些子代理运行。

## Decision

`TeamLiveConnected` 始终订阅 `teamSource.watch(sessionId)`，不再依赖是否存在整队 `RunRecord`；effect 使用独立的取消标记，会话切换或卸载后忽略迟到回调，并且仅 `runId` 变化时不重新订阅。切换 `sessionId` 时同时清空已选成员与折叠展开状态。Harness 实时会话轮询仍按 `runId` 门控。

`SquadTeamSource` 的 `SquadTeamSnapshot.rows` 保持只含直接子会话，使 Squad 视图及其测试夹具不变。`ready` 快照额外携带可选的 `subagents`（`SubagentActivityRow`）：从 `projectionsBySession` 的 `subagentCatalog` 值按先序收集可达后代，预置根会话 id 的 `visited` 集合防环，并在 `external` 条目与 `migration-required` 分支处停止深入。展示名依次取 `label`、会话摘要 `title`、`name`（`continuable`/`external` 模式）或短会话 id；运行标记取 `byId`（`external` 固定为 `false`），`activeSince` 取 `subagentTiming.active.since`。快照相等性同时比较 `subagents`，因此目录数组引用未变但计时或活动状态变化时也会发布新快照。

`watch` 启动时（以及后续目录到达时），`catalogTeamSource` 先订阅会话列表，再只对尚未请求过且目录投影缺失的被观察会话与直接子代理（排除 `external`）请求一次 `refreshProjections`；请求 id 记入单次订阅独立的集合去重并封顶 32 个，同步抛错与 Promise 拒绝都被捕获，不影响本地订阅。`bridgeSessionFaces` 从 `ctx.sessions.refreshProjections` 接入这一可选回调，服务未提供该方法时不传入。

在界面上，未被 Squad 成员 `sessionId` 覆盖的子代理渲染为子代理行（不合成 Lead 成员，也不编造整队总时长）：运行中的子代理列在「正在发生」下并显示实时已运行时长；没有运行中的子代理时其余子代理直接列出、无需展开折叠；`external` 行渲染为不可点击元素。点击非外部子代理行在面板内打开阶段性文本详情（取代原直接跳转的点击决策，见 [Open subagents in an in-panel stage-note detail view](2026-12-22-team-live-subagent-stage-detail.md)），完整会话跳转保留为详情内的显式按钮。没有整队运行也没有子代理时保留原有空态（提示文案同时说明整队与子代理两种触发方式）。当 `transport.state()` 仍在加载或读取失败（`load.phase` 为 `'loading'` 或 `'error'`）且 `extraSubagents` 非空时，`TeamLiveConnected` 直接渲染同一个子代理总览或详情视图，不再藏在加载占位或阻断式错误面板后面；只有没有子代理可列出时才保留阻断式加载/错误面板。在 `'error'` 兜底中，`SubagentOverview` 与 `SubagentDetailView` 接收可选的 `notice` 字符串，以非阻断的 `infoNote`（`role="status"`）展示 `teamLive.loadError` 文案，既有的 5 秒轮询在 `state` 恢复成功后自动清除该提示。`state.models` 不可用时子代理模型名回退为 `driver.model`。文案提供 `zh`/`en` 并在 `dsh-i18n` 镜像 `ru`。

## Alternatives considered

合成 `RunRecord` 或 Lead `TeamLiveMember` 并把普通子代理塞进 `buildTeamLiveModel` 被否决：这会虚构一个正在协调的 Lead 与整队已运行时长，让 `DetailView` 和历史辅助函数的 `run` 类型全面退化为可选，而且在同一会话存在历史整队运行时会遮住新的非小队子代理。

把嵌套后代拍平进 `rows` 再靠 `parentId` 过滤被否决：先序遍历的 `visited` 顺序可能把已通过另一分支访问过的直接子成员漏掉，还会影响 Squad 按 label 匹配成员定义。

点击行后在面板内打开子代理详情页当时被否决：面板只持有目录元数据而没有对话流，直接跳转会话与官方子代理活动的 `goto` 行为一致，也避免编造空泛的时间线。后来被 [Open subagents in an in-panel stage-note detail view](2026-12-22-team-live-subagent-stage-detail.md) 部分取代，后者按需订阅子会话实时事件流。

放宽 `AgentsHostService.state`、允许它在 `ledger.json.lock` 被其他存活进程持有时返回只读快照（`ledger-owned`，例如第二个 DSH 宿主共用同一 `DSH_HOME`）被否决：单写者账本有意拒绝非持有者读取状态，而子代理目录投影、`teamSource` 与子代理会话 retainer 都不读 `ledger.json`，因此「小队现场」应在客户端解耦子代理渲染，而不是削弱宿主账本所有权。

## Consequences

有子代理的普通对话会在「小队现场」看到与会话仓库实时同步的子代理视图；已有 Squad 整队运行时也能看到未重复的非小队子代理。当其他 DSH 进程持有 `ledger.json.lock` 时，非持有者一侧的「小队现场」仍展示子代理列表、模型、上下文占用与面板内阶段详情，只多出一条非阻断的账本提示；没有子代理的会话仍保留完整的加载、错误与重试状态。非整队会话不会开启 Harness 实时轮询。冷启动投影读取对每次被观察会话最多发出一批有上限的 `refreshProjections` 调用。测试位于 `packages/dsh-agents/tests/team-live-subagents.spec.tsx` 与 `packages/dsh-agents/tests/subagent-history.spec.ts`（遵循零基线 `test-standards` 规则），并与既有 Squad 现场测试共同运行。
