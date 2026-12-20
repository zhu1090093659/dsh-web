# Agent Note: 从模型选择器以原生会话启动小队、成员与 CLI Harness

Status: implemented

## Problem

用户想启动整支小队、某个小队成员或外部 CLI Harness 时，过去必须离开输入框去智能体面板、调用面向模型的委派工具，或输入 `@` 提及。面向模型的委派（`subagent_<id>` 或 `agents_delegate`）是在既有会话里启动子代理，而不是打开一个由用户直接驾驶的会话；从 `@` 唤醒 Harness 则会打开挂在根作用域 `shell.overlay` 槽位上的自绘 `HarnessWakeOverlay` 浮框。该浮框在官方对话之外重新实现了流式文本、状态、追问输入、取消与收起，容易偏离原生 DSH 回合与工具卡片，而且目标只存在客户端内存里，刷新页面后不会重新出现。面向用户的契约见 [dsh-agents README](../../../../packages/dsh-agents/README.zh.md)。

## Decision

`dsh-agents` 在 `packages/dsh-agents/src/client/model-menu.tsx` 的模型选择框根菜单中加入「小队与 Harness」入口（`modelMenu.title`），并通过原生会话导航打开所选目标（`uiWorkspace.openSession`，经 `session-faces.ts` 的 `SessionFacesStore` 桥接给插件）。`registerAgentModelMenu` 在官方列表槽位 `conversation.input.model.options` 注册 `AgentModelMenuEntry`（id `dsh-agents-targets`，order 20），在官方按键槽位 `conversation.input.model.pane` 注册 `AgentModelMenuPane`（key 为 `AGENT_MODEL_PANE_KEY = 'dsh-agents-targets'`）。根按钮带 `data-model-menu-pane="dsh-agents-targets"` 并调用 `openPane({ key, title })`，因此 `ModelSelect` 下钻到 `{ kind: 'detail', pane }`，用 `conversation.input.model.pane` 渲染对应面板，并按相同的 `data-model-menu-pane` 属性归还焦点。面板包含搜索框以及小队、各小队成员、已启用 Harness 配置三个分区（Harness 分区省略未启用的配置），按名称、小队、预设、模型与适配器标签过滤；点选时调用 `POST /dsh-agents/api/native/launch` 传入 `{ target }`（已知当前会话 `cwd` 时一并带上），调用 `ensureSessionListed`（摘要尚未进入 `sessions.list` `byId` 时调用 `sessions.refresh()`）并打开返回的 `result.sessionId`（若因 `api-session/added` 尚未到达导致 `openSession` 抛错则重试一次 `ensureSessionListed` 加 `openSession`），只在 `openSession` 成功后才调用 `dismiss()`。失败通过 `reportFailure` 与面板内联错误提示呈现，不跳转页面。

`packages/dsh-agents/src/protocol.ts` 的 `NativeLaunchTarget` 有三种形态——`{ kind: 'squad', teamId }`、`{ kind: 'member', teamId, memberId }` 与 `{ kind: 'harness', harnessId }`——由 `packages/dsh-agents/src/host/native-launch.ts` 的 `NativeLaunchCoordinator` 分发到两条执行路径：

- 未设 `leadHarness` 的小队与未设 `harness` 字段的成员以真正的 DSH 会话运行（`mirror: false`），走进程内 `AgentsHostService.runSquad` 与 `AgentsHostService.run` 并带 `autoTitle: true`。预设、权限、模型与思考档位钉住以及成员简报沿用既有成员运行管线（成员简报缝把简报注入系统提示词）；小队 Lead 运行记录先写入小队账本再返回，`onSquadRun` 通过 `agentTeams.setEnabled(agent, true)` 开启原生 Team 模式（若 `agentTeams` 不可用则告警并在没有原生任务板的情况下继续），名册上下文由 `team:squad` 提供。`autoTitle: true` 跳过手工改名为 `小队 / Lead` 或 `小队 / 成员`，交给官方标题生成器按首条消息生成标题。模型菜单不传 `firstMessage`，由用户在原生输入框输入第一条消息；`/native/launch` 的调用方也可传 `firstMessage` 立即入队。请求里的 `cwd` 只在小队未钉住工作区时作为回退目录，并通过 `workspaceIdForPath` 解析为匹配的 `workspaceRegistry` `workspaceId`，使 `session.create` 把会话挂进该工作区（获得 `workspace.sessionIds` 成员关系）而不是落入未分组。
- 独立 Harness（`kind: 'harness'`）、绑定 Harness 的成员（设置了 `member.harness`）或 Lead 绑定 Harness 的小队（设置了 `team.leadHarness`）在本机 Host 打开原生镜像会话（`mirror: true`），由本地 live `Session` 承载而不是 DSH 模型循环（`packages/dsh-agents/src/host/native-mirror.ts` 的 `NativeAgentMirror`）。`baseCwd` 取小队工作区目录（Harness 目标取 `body.cwd` 或 `process.cwd()`），再由 `resolveHarnessCwd(profile.cwd, baseCwd)` 应用配置自身的 cwd 覆盖。Harness Lead 镜像的 `firstPromptPrefix` 来自 `harnessLeadPrompt(team, undefined, harnessLookup)`（小队名册与简报上下文），Harness 成员镜像的 `firstPromptPrefix` 来自 `harnessMemberPrompt(member, undefined)`（成员简报）；独立 Harness 镜像没有前缀。小队或成员不存在、Harness 配置不存在、未启用或不支持流式协议时，分别以具名 `AgentsError`（`team-not-found`、`member-not-found`、`harness-not-found`、`harness-disabled`、`harness-adapter-unavailable`）拒绝。

镜像会话是外部 CLI 会话的 UI 镜像，不是子代理委派，也不是 DSH 拥有的代理循环：CLI 保留自己的进程、协议、模型与回合循环，本地 `Session` 只是让官方对话界面能够渲染并驱动它。这复用了 [远程会话本机镜像](../architecture/2026-12-19-remote-session-native-mirror.zh.md) 的模式——在 Host 创建本地 live `Session`、用 `uiWorkspace.openSession` 打开、把原生输入框消息桥接到真实后端——而 Harness 配置、持久 CLI 会话与模型发起的委派仍归 [CLI Harness 子插件家族](../architecture/2026-12-19-agents-cli-harness-subplugins.zh.md) 拥有。Harness 与 Harness 成员的 `@` 直接唤醒也走同一镜像启动路径。

## Mirror session lifecycle

`NativeAgentMirror.open` 先通过 `harness.openSession(profile, { baseCwd: cwd })` 打开持久 CLI 进程（启动后空闲，尚未发送提示词），分配本地 id `'session-' + randomUUID()` 与头部 `{ version: 4, id: localId, createdAt, cwd, isSeeded: false, delegationDepth: 0 }`，依次执行 `sessionData.create(header)`（不带 seed）、`sessions.prepare(data, { mode: 'restore' })`、`await data.flush()`、`sessions.enter(session)` 与 `sessions.announce(session)`，再追加 `session/title`（`{ title, messageSeqs: [], source: { kind: 'user' } }`）并 flush。若 `prepare`/`flush` 或 `announce` 失败，会先脱离会话、关闭 `data` 并关闭刚打开的 CLI 会话再抛出错误。由于镜像就是 Host 会话存储中一个普通的顶层本地会话并带有耐久日志，`uiWorkspace.openSession(sessionId)` 直接渲染官方对话行、工具卡片、会话面板、停止按钮与侧边栏会话行，不需要任何插件自绘对话组件。由于 `sessionListMetadata.blank` 只在耐久 `turn/start` 时翻转，而未分组的空白 Hero 工作区 chip 会让输入框处于 `inert`，`installMirrorDisplayBridge`（`src/client/native-mirror.ts`）监听 bridge 中的镜像 id，并在 `byId[id].blank === true && !row.running` 时驱动会话管理器的展示态切换（先 `handleSessionStatus(id, true)` 再 `(id, false)`），让会话直接呈现非 Hero 的 active 内容视图和绑定镜像 id 的原生输入框；普通会话不受影响，耐久 `turn/start` 把 `blank` 置为 `false` 后桥接不再动作。 协调器 `/native/launch` 在 `mirror.open` 前通过 `assertFirstMessageFits` 预校验拼接首条消息长度，并在开镜像后投递首条消息失败时调用 `mirror.discard`（关闭 CLI、经 `workspaceRegistry.archiveSession` 归档冷日志、detach 并移出登记表）回滚；`open` 先解析 `sessionData`/`sessions` 再启动 CLI，且 `session/title` 追加失败同样触发清理。

`HarnessSessionManager` 通过 `HarnessHostFace` 暴露 `sessionSnapshot(id)`（含 `view`、`openSeqs`、`entryTurns`、`turnCounter`）与 `onSessionChange(listener)`。`NativeAgentMirror` 订阅变更事件（40 ms 防抖，`NATIVE_MIRROR_SYNC_DEBOUNCE_MS`）并运行 1.5 秒兜底巡检（`NATIVE_MIRROR_SWEEP_MS`），同步新转录条目并排空待发送队列。`src/index.ts` 中的事件发送通过 `Symbol.for("cordis.root")` 解析 Cordis 根上下文，而不是字符串属性 `.root`（严格 inject 代理会拒绝该字符串读取），且 `emit`/`emitStreamFrame`/`emitStatus`/`syncRecord` 把事件发送或同步异常收容到 `warnFn`，定时器或巡检回调绝不会因未捕获异常崩溃宿主进程。`syncRecord` 按 `seq` 顺序消费高于 `cursorSeq` 的转录条目（跳过 `status` 条目）写入 `record.session`，然后调用 `record.data.flush()`。镜像元数据（`localId`、`profile`、`title`、`cwd`、`harnessSessionId`、`firstPromptPrefix`、`briefSent`、`cursorSeq` 与回合/步骤计数器）以原子方式（0700 目录下经临时文件改名写入 0600 文件）持久化到 `$DSH_HOME/dsh-agents/native-mirrors.json`。插件启动时 `src/index.ts` 构造 `NativeAgentMirror` 与 `NativeLaunchCoordinator`，把协调器传给 `makeAgentsRoutes`，在卸载时释放镜像（中止未完成的流并脱离会话）并调用 `nativeMirror.restore()`。`restore()` 通过 `sessionData.open(localId, { mode: 'write' })`、`sessions.prepare(data, { mode: 'restore' })`、`enter` 与 `announce` 重新打开每个已持久化的本地日志，把悬空的开放步骤或回合用 `step/end` 与 `interrupted` 的 `turn/end` 关闭，重置 `activeHarnessTurn` 后同步；随后 `GET /native-mirror/ids` 重新公布这些 id，让刷新后的浏览器重新启用输入框拦截。（注：官方 `sessionData.open(..., { mode: 'write' })` 已负责写入打断回合关闭事件，当前实现自身不再追加任何 `step/end` 或 `turn/end`，只重置内存标记。）

## Stream and surface contract

回合进行中 CLI 的思考与助手转录条目会原地增长，而原生 DSH 流式渲染依赖瞬时 `agent/assistant-stream` 帧并与一条耐久结算事件对账。`NativeAgentMirror` 在根 cordis 上发出 `agent/assistant-stream` 事件，载荷为 `{ agent: { session: record.session }, frame }`，因此官方 session-controller 的 `SessionAssistantStreamsListener` 与 `AssistantStreamListener` 按本地 `session.id` 归集流累加器，按 `agent.session.seq === 0 ? -1 : agent.session.seq - 1`（非空会话即 `session.seq - 1`）盖上 `startedAfterSeq`，并把线协议帧转发给订阅客户端。官方 follow/增量下发与结算折叠无需修改 DSH 源码或自绘消息组件即可工作。

帧的 `revision` 在一个镜像会话的整个存活期内保持稠密：`record.streamRevision` 从 0 开始，每发出一个 `start`、`chunk` 或 `end` 帧就加 1，跨所有回合连续递增，从不按尝试或回合重置。`dsh-api-session-controller` 的 `SessionAssistantStreamAccumulator` 按会话 id 归集，遇到 `frame.revision !== this.revision + 1`（除 `revision: 1` 的新 `start` 外）的跳号就会丢弃 `activeAttempt`，因此按尝试重置计数器会破坏基线累加器。单次尝试内部的块顺序由独立的 `index` 字段保证，每次尝试从 0 开始稠密递增（`live.chunkCount`）。

每次助手或思考尝试严格按以下顺序执行：

1. `ensureTurn` 与 `ensureStepOpen` 先追加 `turn/start`（Harness 回合推进时，先关闭先前开放的步骤与回合）和 `step/start`，随后 `streamOpenEntry` 在追加本次尝试的任何耐久事件之前发出 `start` 帧 `{ type: 'start', attemptId, revision, turn, step }`。因为本次尝试尚未提交任何事件，宿主盖上的 `startedAfterSeq` 等于 `session.seq - 1`（本次尝试前的最后一条耐久 seq）；客户端 `ClientAssistantStream.attemptForSettlement` 之后只在 `event.seq > attempt.startedAfterSeq`、`event.surfaceOp === 'append'` 且 `turn`、`step` 相同时才匹配结算事件。
2. 当转录条目 `seq` 仍在 `openSeqs` 中且 Harness 回合仍活跃时，`chunk` 帧把新增后缀以 `reasoning-delta`（`thought`）或 `text-delta`（`assistant`）发出，携带稠密 `index` 与单调递增的 `revision`。客户端将其渲染为瞬时 `assistant/live-chunk` 行。
3. 条目就绪结算时，`commitAssistantBlocks` 追加一条带 `{ surfaceOp: 'append' }` 的耐久 `assistant/message`，包含非空 `reasoning`/`text` 内容块、`message.source = { kind: 'model', provider: profile.adapter, model: profile.model ?? profile.id }` 与由 `buildStreamRecords` 构建的内嵌 `stream` 记录（连续的就绪思考/助手条目合并提交；`error` 条目绝不写入模型助手消息，而是记录 `turnError`，以 `{ kind: 'error', error: { message, code: 'UNKNOWN' } }` 作为 `turn/end` 原因结束回合，由官方聊天的 `turn-error` 视图直接渲染错误提示）。后台投递丢弃超限排队消息或重开失败暂停时也会追加独立的 `turn/start` + `turn/end` 错误回合以原样呈现原因，并在 `/native-mirror/status` 返回 `droppedRequestIds` 供客户端轮询退休滞留的乐观气泡。
4. 追加完成后立即发出 `end` 帧 `{ type: 'end', attemptId, revision, index: chunkCount, outcome: { kind: 'committed', eventType: 'assistant/message', seq } }`，其中 `seq` 取自刚追加的事件（`appended.seq`，回退为 `session.seq - 1`）。客户端按 seq 与 `eventType` 找到 `pending.get(seq)`，把耐久 `assistant/message` 发布一次并保存 `retainedAttempt`，让瞬时行继续显示而不重复。空文本或已释放的尝试改为发出 `outcome: { kind: 'abandoned' }` 的 `end`。
5. 紧接着在已提交的 `end` 之后追加同一 `(turn, step)` 的 `step/end`（关闭 `record.stepOpen`）。当这条与 `retainedAttempt.turn`、`step` 匹配的耐久 `step/end` 到达时，客户端 `publish` 返回 `retireAttemptId: retained.attemptId`，在同一次发布中随步骤结束一起退场保留的瞬时块。

`assistant/message` 事件从不使用 `surfaceOp: 'replace'`，因为 `dsh-session` 的 `assertSourceEventReferences`（`surface.ts`）禁止 `assistant/message` 携带 `sourceEventSeqs`（报错 `assistant/message embeds its source stream and cannot carry sourceEventSeqs`，且 `sourceEventSeqs` 一旦出现就必须非空），而区间 `[startSeq, endSeq]` 上的 surface `replace` 又要求 `sourceEventSeqs` 覆盖区间内每一个被遮蔽的 surface 节点（报错 `surface replace: sourceEventSeqs must include every shadowed surface node`）。因此用 `assistant/message` 去 `replace` 任何非空 surface 区间都无法同时满足两条规则。改为追加一条自带 `stream` 内嵌来源流的 `surfaceOp: 'append'` 结算 `assistant/message`，既不遮蔽任何节点，又满足客户端结算折叠。

工具条目先等到终态（`isTerminalTool` 只认 `completed` 或 `failed`），再在独立步骤中发出：`step/start` -> 带 `tool-call` 块、`surfaceOp: 'append'` 的 `assistant/message`（`callId` 为 `harness-call-<entry.seq>`，名称 `harness_<kind>` 并把 kind 中非字母数字字符替换为 `_`，参数为 `{ title }` 的 JSON）-> 成对 `tool/call` 与 `tool/result`（`tool/result` 同样 `surfaceOp: 'append'`，失败时 `isError` 为真）-> `step/end`。原生工具卡片直接渲染它们，不需要自定义工具帧，进行中的工具调用也不会以半截参数闪烁。

## User messages, reopen and permissions

`user` 转录条目追加 `{ surfaceOp: 'append' }` 的 `user/message`，`content: [{ type: 'text', text }]`，`source` 为 `{ kind: 'user', ...(requestId === undefined ? {} : { rpcId: requestId }) }`。当没有进行中的 Harness 回合且 `cursorSeq` 之上没有剩余转录条目时，`closeLocalTurn` 结束开放的步骤/流并追加 `turn/end`：若 `cancelRequested` 为真，reason 为 `{ kind: 'aborted', reason: { kind: 'user' } }`，否则为 `{ kind: 'completed' }`。`emitStatus` 只在运行标记变化时发出 `api-session/status`（`localId, running`），让原生停止按钮与侧边栏运行指示跟随 CLI 回合。

在 CLI 关闭或退出后于后续消息时自动重开会保持同一个本地会话 id 和日志：`ensureHarnessSession` 在绑定会话缺失、关闭/失败或未就绪时通过 `harness.openSession` 重开新 CLI 进程并重置 `cursorSeq`、`activeHarnessTurn`、`briefSent`、`displayQueue` 与 `cancelRequested`。提示词在 `record.queue` 中按 FIFO 排队（上限 `NATIVE_MIRROR_MAX_QUEUED` = 32，`prompt()` 超限时抛 `harness-session-busy`），`drainQueue` 只在空闲时逐条发送。拼接后超限的排队提示词会被丢弃一次并记录 `warnFn` 与带异常收容的 `api-session/error`，绝不静默丢失或抛给后台 `.catch`。后台 `ensureHarnessSession` 连续失败会累加 `reopenFailures`；达到 `NATIVE_MIRROR_MAX_REOPEN_FAILURES`（3）时置 `queuePaused = true`、发出 `api-session/error` 并暂停后续巡检发送，直到下一次显式 `prompt()` 重置 `queuePaused` 与 `reopenFailures`。重开的 CLI 进程不做协议级会话恢复，既往轮次保留在本地日志中，但只把本进程尚未发送的 `firstPromptPrefix` 与当前提示词送入新进程。

`briefSent` 与 `displayQueue` 把 CLI 实际收到的内容同用户气泡展示分开：`!record.briefSent && record.firstPromptPrefix !== undefined` 时 `driverText` 为 `firstPromptPrefix + '\n\n' + item.text`，`message` 接收后 `briefSent` 置为 true，后续存活进程轮次只发 `item.text`；`displayQueue` 把每个 `user` 条目配回干净用户原文与 `source.rpcId` 用的 `requestId`。`cancel` 收集未发出的排队 `requestId`、清空 `queue`、置 `cancelRequested = true`，并用 `try/catch/finally` 包裹 `harness.cancelSession` 使 `syncRecord` 必定执行、`cancelRequested` 事后清除（即使 CLI 取消失败也不会让后续正常回合误标为 aborted），返回 `{ accepted: true, droppedRequestIds }`。

## Composer interception and manual permissions

`packages/dsh-agents/src/client/native-mirror.ts` 持有 `MirrorBridge`（由 `GET /native-mirror/ids` 支撑的可观察镜像 id 集合）。`installMirrorBridgeSync` 在启动、`sessions.list` 出现真正未知新 id（250 ms 去抖，跳过已确认的 `nonMirrorIds`）、窗口 `focus`/`online`、`visibilitychange`、连接代次变化与 `connection/reset` 时刷新（并发去重且不丢失本地 `add` 的 id）。`installNativeMirrorPromptBridge` 通过 `ctx.inject` 只包装 `remote.session` 的 `prompt` 与 `cancel`（释放时恢复原描述符）：已知镜像走镜像传输层，已确认非镜像同步透传 `original`，未知 id 先等待一次 `bridge.refresh([sessionId])` 且只在确认非镜像后才透传 `original`；若刷新失败且 id 仍未确认则返回失败 `RemoteResult`，绝不让镜像会话落到宿主 `ctx.agents.resume`。刷新补入新 id 后，`bridge.subscribe` 自动驱动显示桥与权限监听识别这些 id。

对已确认镜像 id，拦截的 `prompt` 只从非空字符串或全为 `{ type: 'text', text }` 的数组提取文本，否则本地返回 `mirror.textOnly` 失败结果而不发 HTTP。合法提示词转发到 `POST /native-mirror/prompt` 并返回 `{ ok: true, value: { accepted: true, droppedRequestIds } }`。拦截的 `cancel` 请求 `/native-mirror/cancel`；对返回的 `droppedRequestIds`（被 cancel 丢弃、未送达 CLI 的排队提示词），客户端在本地会话对象（`sessions.binding(sessionId)?.session`，带类型与异常保护）上调用 `retireFailedSubmission(requestId)`，让被取消排队的乐观气泡立即退休，已发出的提示词仍由耐久 `user/message` 的 `source.rpcId` 退休回显。`mode` 仍只作 FIFO 排队而不在回合中途插话。

手动权限请求（`profile.permissions: 'manual'`）停在 Harness 会话上，并展示在 `NativeMirrorStatusView.permission` 中。`packages/dsh-agents/src/client/mirror-permission.tsx` 在 `conversation.session.header.actions` 挂载 `MirrorPermissionWatch`（id `dsh-agents-mirror-permission`，order 1000）：只有 `bridge.isMirrorSessionId(sessionId)` 为真时，引用计数的 `MirrorPermissionController.watch` 才每 600 ms（`MIRROR_PERMISSION_POLL_MS = 600`）轮询一次 `POST /native-mirror/status`，普通会话从不轮询。每次状态响应还会在权限分支前执行 `syncMirrorRunning`：当轮询 `view.running` 与摘要 `running` 不同时调用 `sessions.handleSessionStatus` 恢复客户端运行中状态与停止按钮。

当状态返回新的 `permission.requestId` 时，`MirrorPermissionController` 构造 `MirrorPendingPermission`（`kind` 为 `'harness-permission'`，`key` 为 `<sessionId>:harness-permission:<requestId>`，未结算时 `answerable` 为真）并通过 `uiSession.registerPendingInteraction(() => 1)`（从 `ctx.get('uiSession')` 惰性解析）发布；权限清除、引用释放或组件销毁时撤回发布；轮询短暂失败保留上一次已发布的交互。`MirrorPendingPermission.answer(optionId)` 忽略未知选项或重复作答，先把自己标记为已结算（出错时回滚），向 `/native-mirror/permission` POST `{ localSessionId, requestId, optionId }` 后重新轮询；宿主侧 `NativeAgentMirror.permission` 在绑定的 CLI 会话上调用 `harness.respondPermission`，会话不再存活时抛 `harness-session-closed`。

渲染走 `conversation.composer` 槽位（`priority: 5`，`select` 只在 `isMirrorPendingPermission` 匹配时返回 `owner.pendingInteraction`）。`MirrorApprovalPanel` 调用 `renderFactorySlot('conversation.approval.card', cardInput)` 并传入 `requestKey`、`title`、`description`（`summary`）、`canAnswer`、`onAllow`、`onReject`，当 `allow_always` 与 `reject_always` 两个选项同时存在时还传入 `remember: { onAllow, onReject }`，让官方审批卡替换输入框位置显示。当 `renderFactorySlot` 不存在时，退化为直接渲染 `options` 按钮列表。

## Routes and security

6 条原生路径按顺序追加在 `DSH_AGENTS_ROUTE_PATHS`（`packages/dsh-agents/src/protocol.ts`）原有 19 条之后，使 `/dsh-agents/api` 下的冻结路由契约变为 25 条，并由 `tests/protocol.spec.ts` 逐字锁定。`packages/dsh-agents/src/host/routes.ts` 的 `makeAgentsRoutes(service, isTrusted, native?)` 按相同顺序把它们注册为 `exact` 路由：

| Route | Method | Request body and success response |
| --- | --- | --- |
| `/dsh-agents/api/native/launch` | `POST` | `{ target, cwd?, firstMessage? }` -> `{ sessionId, mirror }` |
| `/dsh-agents/api/native-mirror/ids` | `GET` | 无请求体 -> `{ sessionIds: string[] }` |
| `/dsh-agents/api/native-mirror/prompt` | `POST` | `{ localSessionId, text, requestId?, mode? }` -> `{ accepted: true }` |
| `/dsh-agents/api/native-mirror/cancel` | `POST` | `{ localSessionId }` -> `{ accepted: true }` |
| `/dsh-agents/api/native-mirror/permission` | `POST` | `{ localSessionId, requestId, optionId }` -> `{ ok: true }` |
| `/dsh-agents/api/native-mirror/status` | `POST` | `{ localSessionId }` -> `NativeMirrorStatusView`（`localSessionId`、`title`、`profileName`、`status`、`running`，可选 `permission` 与 `lastError`） |

`makeAgentsRoutes` 的全部路由统一映射为 `auth: 'anonymous'` 并经过 `guard`：要求 `sec-fetch-site !== 'cross-site'` 且 `isTrusted(req)`（来自 `createAgentsTrust(connection)` 的回环/来源信任），否则返回 403 `forbidden`。HTTP 方法不符返回 405 `method-not-allowed`。POST 请求体经 `post(req, res)` 在 64 KiB `AGENTS_BODY_LIMIT` 下读取，并由严格 `exactKeys` 解析器（`parseNativeLaunchBody`、`parseNativeMirrorPromptBody`、`parseNativeMirrorCancelBody` / `parseNativeMirrorStatusBody`、`parseNativeMirrorPermissionBody`）解析，未知键、空文本或超过 `HARNESS_PROMPT_MAX_LENGTH`、非法 id 一律返回 400 `invalid-request`。当 `makeAgentsRoutes` 未传 `native` 时，`/native-mirror/ids` 返回 `{ sessionIds: [] }`，其余五个处理函数拒绝并返回 503 `harness-adapter-unavailable`。

既有 `/run` 与 `/squad/run` 的 HTTP 解析器保持不变：`parseRunRequestBody` 仍只接受 `teamId`、`memberId`、`firstMessage`、`parentSessionId`，`parseSquadRunRequestBody` 仍只接受 `teamId`、`goal`、`firstMessage`。`RunRequestBody` 与 `SquadRunRequestBody` 新增的 `cwd` 和 `autoTitle` 字段仅供进程内调用使用，不能通过 `POST /run` 或 `POST /squad/run` 传入。`POST /harness/run` 以及 `/harness/live`、`/harness/message`、`/harness/cancel`、`/harness/permission`、`/harness/close` 路由也保持不变，继续供模型工具卡片、会话面板活动与智能体面板运行历史使用。

## Mention integration and locales

`packages/dsh-agents/src/client/agent-mention.ts` 保留 `inputTriggers` 源（`name` 为 `agents`，order -1）与 `CommandClaim` 管线。无 Harness 的 DSH 成员在首位 `@` 选取或 `matchSpace`/`matchClaim` 芯片提交时仍调用 `transport.run`（`POST /run`，把当前 `sessionId` 作为 `parentSessionId` 传入）并打开 `run.sessionId`。绑定 Harness 的成员调用 `transport.nativeLaunch({ target: { kind: 'member', teamId, memberId }, ...(task === '' ? {} : { firstMessage: task }) })`：任务为空时只打开镜像会话，成员简报留在 `firstPromptPrefix` 等首条输入框提示再发；任务非空则立即作为 `firstMessage` 发送。直接选 Harness 配置（`entry.kind === 'harness'`）仍在本地拒绝空任务（返回 `mention.harnessNeedsTask`），并调用 `transport.nativeLaunch({ target: { kind: 'harness', harnessId }, firstMessage: task })`。两条镜像分支都把 `result.sessionId` 加入 `MirrorBridge`，并通过 `uiWorkspace.openSession`（`faces.getSnapshot().openSession`）打开，返回 `mention.nativeOpened` 提示。附件仍在本地拒绝，行内（非首位）`@` 选取仍插入纯文本 `@handle `。`NativeLaunchRequestBody` 没有 `parentSessionId`（`exactKeys` 只允许 `target`、`cwd`、`firstMessage`），因此原生启动的镜像会话是独立的根会话（`delegationDepth: 0`），而不是唤醒方会话活动面板里的子代理子项。

`HarnessWakeOverlay.tsx`、`harness-wake.ts` 和 `tests/client-harness-wake.spec.tsx` 已删除，`harness-live.module.css` 中仅浮层相关的样式规则已移除（样式表文件本身保留给工具卡片与活动视图继续使用），`panel.tsx` 不再注册 `shell.overlay`（槽位 id `dsh-agents.harness-wake` 不再存在），`client/index.ts` 也不再创建 `HarnessWakeStore`。它们的替代方案是通过原生会话打开（`uiWorkspace.openSession`）进入由本地 live Session 支撑的镜像会话。工具卡片 `tool.call.toolview` 视图、会话面板活动与智能体面板运行历史记录保持不变。

UI 文案在 `packages/dsh-agents/src/client/locales.ts`（`zh` 键源与 `en`）和 `packages/dsh-i18n/src/client/ru/agents.ts`（`ru`）之间同步：移除 `mention.harnessStarted` 与四个 `harness.wake.*` 键，新增 `mention.nativeOpened`、九个 `modelMenu.*` 键和六个 `mirror.*` 键，并带有一致的 `{name}` 或 `{count}` 占位符。按 [i18n 契约](../../../../docs/i18n.md)，俄语字典集中放在 `dsh-i18n` 包中。

## Testing

覆盖位于 `packages/dsh-agents/tests/`：`native-mirror.spec.ts` 覆盖打开会话的标题与 cwd、瞬时流式与干净耐久提交、仅终态工具投影、回合中提示词排队、CLI 关闭后在同一原生日志重开并重发简报、取消产生 `aborted` 回合结束、手动权限作答，以及释放后从登记表恢复。`native-launch.spec.ts` 覆盖 DSH 成员与 DSH 小队 Lead 真会话启动的钉住/Team 模式/自动标题、Harness 成员与 Harness Lead 镜像 `firstPromptPrefix` 接线，以及对未知或禁用目标的具名拒绝。`model-menu.spec.tsx` 覆盖分区、搜索、面板下钻、启动/打开与失败上报以及槽位释放；`mirror-permission.spec.tsx` 覆盖仅镜像的 prompt/cancel 转发（普通会话不受影响）、`uiSession` 发布与撤回、非镜像不轮询、审批卡工厂与回退渲染。`native-mirror-ux.spec.tsx` 覆盖 prompt 与巡检时的事件发送异常收容、仅镜像的展示态激活且 `running` 复位为 false、`ensureSessionListed` 加 `openSession` 重试与 `dismiss` 顺序，以及 DSH 成员/Lead 的 `workspaceId` 与 `cwd` 解析；`agent-mention.spec.ts`、`client-registration.spec.tsx` 与 `protocol.spec.ts` 覆盖 `@` 原生打开、槽位注册与 25 条路径清单。返工新增测试覆盖跨标签页刷新恢复与回退前确认、`droppedRequestIds` 退休、刷新后恢复 `running`、启动回滚/discard、重开退避暂停、error 回合结束与无重复恢复关闭符。

在本 checkout 中已验证：全量包测试 `pnpm --filter @linxin666/dsh-agents test` 50 个文件通过（563 个通过、1 个跳过）；包级 `typecheck`、根 `pnpm lint`、`pnpm test:standards`、`pnpm docs:check`、`pnpm i18n:check` 与 `pnpm emoji:check` 均通过。

## Alternatives considered

在模型目录里伪造目录模型（fake catalog models）被否决：供应商/模型目录条目表示钉到既有会话上的 LLM 路由（`ModelSelection` 与 `session/modelCatalog`），选中伪模型会改掉当前会话的模型设置，而不是启动目标并打开其会话；它也无法干净表达三种目标类型（尤其是不对应 LLM 路由的 CLI 配置），还会污染共享模型目录与模型选择逻辑。官方 `conversation.input.model.options` 与 `conversation.input.model.pane` 槽位本来就是为插件自有的根入口与详情面板准备的。

复用或替换 `MODEL_PANE`（`ModelSelect.tsx` 中的 `{ kind: 'model' }`）被否决：`MODEL_PANE` 是模型拥有者内置的模型/推理下钻状态，绑定在模型目录上；第三方贡献应下钻到带插件 key 的 `{ kind: 'detail', pane }`，并在 `conversation.input.model.pane` 解析。带 `openPane` 与匹配 `data-model-menu-pane` 的 `conversation.input.model.options` 按钮已经免费提供键盘、焦点归还与 Escape 处理。

为模型选择器与 `@` 启动保留自绘实时浮层（`shell.overlay` 里的 `HarnessWakeOverlay`）或插件侧边抽屉被否决：它重复实现了本已存在的原生流式文本、工具渲染、输入框、停止与权限 UI，容易偏离官方回合结构（与 [远程会话本机镜像](../architecture/2026-12-19-remote-session-native-mirror.zh.md) 中自绘远程视图的问题同源），而且目标不会像普通会话那样作为侧边栏会话行存在。

把外部 Harness 运行包装成真正的 DSH 子代理会话或通过 `agents_delegate` 委派来换取原生对话被否决：DSH 代理会话拥有宿主模型循环、模型选择与 `session.prompt` 回合，而外部 CLI 拥有自己的协议、模型与工具。面向模型的 `agents_delegate`（见 [团队委派记录](../architecture/2026-12-19-agents-team-delegation.zh.md)）也是在父会话内部启动子级委派，而不是从模型选择器打开一个由用户驱动的根会话。只把 UI 面镜像到本地 live Session 可以避免额外多花一轮中继模型，同时让执行留在 CLI 内。

按每个块追加局部耐久 `assistant/message` 或用 `surfaceOp: 'replace'` 提交流式文本被否决：`assistant/message` 禁止 `sourceEventSeqs`，因此对 `assistant/message` 做 `replace` 不合法；而按块追加局部消息会用重复条目污染耐久 surface，而不是每次尝试结算一条消息。用瞬时 `agent/assistant-stream` 的 `start`/`chunk`/`end` 帧配合一条仅追加的 `assistant/message` 与收尾的 `step/end`，才是官方的结算协议。

全局拦截 `remote.session.prompt`/`cancel`，或为 `cwd` 和 `autoTitle` 放宽 `/run` 与 `/squad/run` 的 HTTP 解析器被否决：全局拦截可能把普通 DSH 会话错误地导离宿主运行时；放宽既有 HTTP 解析器则会扩大冻结的外部请求体契约。把拦截限制在 `MirrorBridge` 的 id 集合内，并新增带严格 `exactKeys` 的独立 `native/launch` 解析器，可以保持普通会话与既有 HTTP 调用方完全兼容。

## Consequences

模型选择器启动与 Harness/成员 `@` 唤醒现在对全部三种目标都通过 `uiWorkspace.openSession` 打开原生 DSH 会话：DSH 小队与 DSH 成员打开真 DSH 会话，带钉住、简报、小队 Lead 的 Team 模式与官方自动标题；Harness 配置、Harness 成员与 Harness Lead 打开本地 live 镜像会话。用户看到的是官方对话行、工具卡片、停止按钮、侧边栏会话行与审批卡，而不是浮框。镜像会话是存放在 Host 会话存储中并出现在侧边栏的顶层本地会话，其镜像元数据持久化在 `$DSH_HOME/dsh-agents/native-mirrors.json` 并在 Host 重启时恢复，本地日志保留在磁盘上。`shell.overlay` 不再承载任何 `dsh-agents` 槽位。

已知限制：镜像输入仅支持文本——附件与非文本内容块在调用宿主前就在本地以 `mirror.textOnly` 拒绝。`/native-mirror/prompt` 校验虽接受 `mode: 'steer'`，但镜像并不应用它，提示词始终按 FIFO 排队（最多 32 条）而不是对进行中回合插话；镜像工具调用也只在到达终态后出现，不流式展示参数。CLI 进程关闭或被逐出后重开时，新 CLI 进程不携带既往对话上下文（没有协议级会话恢复），只会收到 `firstPromptPrefix` 与当前提示词。镜像要求配置已启用、适配器声明持久流式 `protocol`，且宿主具备 `sessionData` 与 `sessions` 服务；未声明 `protocol` 的自定义适配器在 `openSession` 时以 `harness-adapter-unavailable` 失败，不会回退到一次性运行。

`agy` ACP（使用 `agy acp` 的 Antigravity 配置）要求 `agy` CLI 已安装并在实际运行它的机器上完成登录认证。`harness-driver-acp.ts` 的 ACP `initialize` 在 `clientCapabilities` 中声明 `terminal: false` 与 `auth: { terminal: false }`，非交互的 `agy acp` 在 DSH 内没有登录流程（见 [Antigravity 适配器 README](../../../../packages/dsh-agents-antigravity/README.zh.md)）；`dsh-agents` 不保存供应商凭据，因此未认证的 CLI 会在会话启动时失败，而不会弹出交互式登录界面。配置的 `command`、`args`、`env` 与 `cwd` 仍以宿主用户权限执行，安全模型沿用 [CLI Harness 子插件家族](../architecture/2026-12-19-agents-cli-harness-subplugins.zh.md) 中描述的 Harness 账本边界。