# 移动 Agent 运维台桥接核心（minor 23）与子代理/重连同步缺陷根因记录

日期：2026-12-27
范围：`packages/dsh-remote-bridge` 独占（不触碰 terminal 方法，不发明宿主 API，宿主为事实源）。

## 1. 协议与能力契约（minor 只升一次：22 -> 23）

- `MINOR = 23`，`PROTO = 1`；`SERVED_CAPABILITIES` 末尾追加 15 个能力：`approvals.query.v1`、`push.prefs.v1`、`push.fcm.v1`、`host.ops.v1`、`jobs.output.v1`、`jobs.kill.v1`、`schedule.v1`、`queue.v1`、`queue.edit.v1`、`search.v1`、`session.file-references.v1`、`prompt.file.v1`、`files.read.v1`、`diagnostics.v1`（14 个方法门控能力 + `push.fcm.v1` 平台能力，共 15 个）。
- 29 个新方法进入 `KNOWN_METHODS`，并集中在 `METHOD_CAPABILITY`（`src/core/protocol.ts`）做客户端声明门控：未在 `hello.cap` 声明对应能力即回 `unknown-method`，且在 `unpaired` 检查前短路、不读取宿主任何状态。`session.prompt` 文件 receipt 参数另要求 `prompt.file.v1`；`push.register` 的 `platform:"android"` 要求 `push.fcm.v1`。
- 精确 `WIRE_TABLE`（`src/core/wire.ts`）：依据 DSH `0.4.0-rc.1` 各包生成的 `lib/typert.host.js` `TYPERT.invocations` 描述符核对：
  - `job/follow`、`job/kill`、`session/state`、`session/updateQueue`、`session/resumeQueue`、`session/searchStream`、`subagents/prompt` 及 `schedule` 的 `request` 参数方法均为 `{request: {...}}`；`schedule/{deliveryLimits,catalog,deleteInactive}` 为零参数（`wire:'none'`）。
  - `fileReferences/list` 为 `{agentId, query}`（lookup `agent` -> wire `agentId`）；`fileUploads/upload` 为 `{agentId, request}`。
  - `workspaceFiles/*` 的 lookup `workspaceFileScope` wire 名为 `workspaceFileScopeId`，因此 `list`/`stat` 为 `{workspaceFileScopeId, location}`，`read` 加 `range`，`readBytes` 加 `options`，`search` 加 `request`（全部平铺键，不包进单一 `request`）。`range` 与 `options` 在描述符中为必填键，缺省也发送 `{}`。
  - `subagents/interruptByUser` 参数名为 `childSessionId`（`wire: {names:['childSessionId']}`）。

## 2. 关键宿主事实与设计取舍

- 审批：宿主 `ApprovalRequest` 真实字段为 `toolName`、`callId?`、`reason?`、`displayReason?`、`agent`、`signal`。桥只补充这些真实字段（外加本地 `createdAt`），并分别按 1024/256/2048 字符截断；`approval.list` 与 `question.list` 同形回 `{approvals, complete:true}`，`approval.resolve` 按 id 结算不变。
- 推送偏好：策略对齐 Whale iOS `NotificationPolicy`——`mutedSessions` 屏蔽该会话全部事件；`quietHours` 与 `tier:"decisions"` 只屏蔽非决策事件（`turn-end`/`turn-error`），不屏蔽 `question`/`approval`。过滤发生在 `PushNotifier` 对每个目标调用 `sender.send` 之前，且 `onReport` 计数只含真正尝试发送的目标。
- `push.register` Android 形态与 Whale `FcmPushRegistrar.kt` 逐字段一致（`deviceToken` 1–4096 字节无空白/控制符、`environment:"production"`、`platform:"android"`、缺席 `liveActivityTokens`）。直连 FCM 为 HTTP v1 data-only（RS256 服务账号 OAuth JWT 交换，私钥只读环境变量 `DSH_REMOTE_BRIDGE_FCM_*`），未配置直连 FCM 但有 `relayToken` 时走 `/v1/push/relay`。
- 深链与分类：`url` 保持 `whale://session/<sessionId>`（Android `PushNotificationRouter.isValidSessionDeepLink` 拒绝带 `?` 的 URL），`hostTag` 与 `approvalId` 放在顶层字段/FCM data 字符串。`question` 分类修复为 `dev.dsh.Whale.category.question.<fnv1a64(sessionId/callId)>`，与 iOS `NotificationCategories.identifier(for:)` 的 FNV-1a 64 位算法一致（测试向量：空串 `cbf29ce484222325`、`"a"` -> `af63dc4c8601ec8c`、`s-1/c-1` -> `ee8dcfd4f2014210`）。注意 iOS 只为 `store.questions` 中已知问题注册动态分类，未知问题仍退回无按钮横幅（点开深链重读事实）。
- 写操作不盲重试：宿主 `session/prompt` 有 `hasPromptRequest(requestId)` 持久去重，故保留既有 `service-unavailable` 重试是幂等的；而 `job/kill`、`updateQueue`、`resumeQueue`、`fileUploads/upload`、`subagents/prompt`、schedule 写方法均无同等盲重试保证，统一单次调用并在 `service-unavailable` 立即返回。`subagents/prompt` 只在宿主明确以 `session/agent-busy`（子代理归属围栏，admission 之前拒绝）拒绝普通 `session/prompt` 后才回退调用一次，同一 `requestId` 不丢。
- `schedule.v1` 覆盖宿主全部 9 个 Remote（`deliveryLimits`、`catalog`、`create`、`list`、`view`、`history`、`run`、`deleteInactive`、`edit`）；宿主 Cordis `schedule/changed` 事件在 `index.ts` 订阅（结构化 `ctx.on` 避免硬依赖可选包类型），经 `BridgeHub.noteScheduleChanged` 100ms 合并广播 `schedule.changed` 提示给声明 `schedule.v1` 的连接。未挂载 `schedule` 时按 `ctx.typert.local.get('schedule/<method>')` 预检或 `method-unavailable` 错误码映射为 `schedule-unavailable`。
- `jobs.output` 基于 `job/follow` 真实字节游标（`from`/`next`/`lossy`）：因为运行中 Job 的流在 `opened`/输出后保持挂起，桥必须在字节预算或静默窗口（250ms）到达时中止流并返回精确 `next` 字节偏移，而不是等流自然结束。
- `search.global` 基于 `session/searchStream`（流以 `done` 自然结束），把 `seen` 作为分页游标编码进 `nextCursor`，如实透传 `available`、`complete`、`hasMore`（索引未启用时 `available:false` 不是错误）。

## 3. 运行时缺陷根因与桥侧修复

### 缺陷 A：子代理多后，打开子代理对话一直加载直至超时
根因链（结合 DSH 源码核实）：
1. 宿主 `session/follow`（`web/controller.ts`）与 `session/events` 调 `validateAddress`：子会话必须以 `{kind:'subagent', parentSessionId, childSessionId}` 寻址，否则抛 `session/agent-busy`（`history.ts:72-83`）；且要求 `header.parentSession === address.parentSessionId`。
2. 桥原先只从非归档 `session.list` 行学习 `#lineage`（`#readRoster` 先过滤归档行再 `#rememberLineage`），且 `#parentOf` 只查 `session.list`：归档子会话、冷子会话不在列表（或列表读取失败）时拿不到父 id，`session/agent-busy` 回退失败，导致打开子会话失败或客户端反复重试。
3. 嵌套子代理（子代理的子代理）原 `#unfollowable` 只检查直接父会话是否在 `#authorized`，未打开中间父会话即拒绝。
4. `#ensureSubscription` 原样复用旧订阅而不核对 `SessionAddress`；一旦血缘后补/变化，订阅仍指向旧地址。`#drain` 在 `await iterator.next()` 返回后未检查订阅已中止/被替换即发出增量，退役流可污染新会话。
5. 宿主对 `origin:'subagent'` 会话拒绝通用 `session/prompt`（`agent.ts` `hasApiSessionSubagentOwner` / `apiSessionSubagentOwnershipError`），子会话内发消息被错误路由到普通 `session/prompt`。

桥侧修复：
- `#rememberRawLineage` 在归档过滤前从全部原始列表项记录子代理父链接；新增 `lineageOf`（`index.ts` `sessionLineageOf`）优先读在线 `sessions.get(id).header`、再读冷会话 `sessionPersistence.stat(id).header`（5 秒超时保护），仅 `origin === 'subagent'` 才提取 `parentSessionId`，防 rewind/fork 分支被误当子代理。
- `#openSubscription` 与 `#storePageOf` 对 `session/agent-busy` 以 `subagent` 有界重试一次；对 `subagent/unauthorized` 强制重查父 id，仅在新旧不同才再试一次（不盲重试同一错误地址），且重试前检查订阅未中止/销毁。
- `#unfollowable` 向上走祖先链（32 层上限、防环），任一祖先在 `#authorized` 或经宿主头确认的非子代理根会话存在即放行；保留对未知/未授权孤立父链的 `session-not-followable` 预检。
- `#ensureSubscription` 比较 `sameSessionAddress(existing.address, desired)` 且检查未中止；地址变化立即 `#forget` + `abort` 旧订阅并按新地址重建；`#drain` 每次 `next()` 后先查未中止且仍为当前订阅再发增量。
- 已知子代理 `session.prompt`/`session.interrupt` 改路由到真实 `subagents/prompt`（`{requestId, childSessionId, delivery, content}`，返回 `{accepted:true, messageId?}`）与 `subagents/interruptByUser`；未知子代理由 `session/agent-busy` 单次回退并经 `lineageOf` 确认。

### 缺陷 B：重连主代理后消息排布与是否已发送状态不同步
桥侧根因：
1. `#openFollow` 一拿到基线就立即 `void #drain(...)`，导致 `seq > cursor` 的实时 `session.delta` 在 `handleText` 写出快照 `res` 之前先上 socket；客户端先应用增量再落地快照时发生覆盖/重复。重开旧订阅退役竞态下旧流帧也会混入。
2. `turnsOfRecords` 未按 `seq` 排序、未按 `seq` 去重；窗口切在回合中间（无 `turn/start`）时把回合 `seq` 硬编码为 `0`（`dsh-frames.ts`），客户端按 `turn.seq` 排布/合并时错位；`pageTurns`/`turnsAbove` 也未按 `seq` 去重。
3. 宿主 `session.prompt` 在入 agent 收件箱（`agent/inbox/spliced` 事件）时即返回 `accepted:true`，而 `user/message` 事件要等循环 step 消费收件箱时才追加（`core/agent-loop/src/agent.ts:451-459` 与 `inbox.ts:309`）。桥快照裁剪集 `RENDERED_ENTRY_TYPES` 不含 `agent/inbox/spliced`。客户端在 `accepted` 即出队 Outbox、重连后只用快照 `turns` 替换 `transcript` 且重置 `userMessages` 账本时，会把仍在队列里的提示误判丢失/未发，随后 `user/message` 到达又追加一行，造成排布与已发送状态错位。

桥侧修复：
- 快照读取期间按 `sessionId` 缓冲在线 `session.delta`（带 `eventSeq`），在 `handleText` 写出快照响应帧之后再释放；成功快照释放时丢弃 `eventSeq <= lastSeq` 的持久增量（基线已含），保证响应先行且无重叠重复。缓冲上限 4096 条防爆内存（超限提前释放）。
- `turnsOfRecords` 稳定按 `seq` 排序、`seenSeq` 去重，部分回合切片以首条真实 entry `seq` 作为 `turn.seq`；`pageTurns`/`turnsAbove` 同步按 `seq` 去重。保留既有测试锁定的快照 `hasMore` 语义（只描述本次投影页）不变。

### 纯客户端问题与明确集成约束（桥无法代劳）
1. Outbox 认领必须用稳定 `requestId`：Outbox 项跨重试/重连保持同一 `requestId`（iOS `entry.requestID` 与 Android `OutboxEntry.requestId` 已满足，须保持）；客户端应优先以 `user-message.optimisticId === requestId`（桥从宿主 `source.rpcId` 原样投影）认领乐观行，仅在 `optimisticId` 缺席时回退文本 `expectEcho`。纯文本匹配在两条同文提示并发入队时必然错配。
2. 入队 `accepted` 不等于已落 `user/message`：客户端在 `session.prompt` 回 `accepted:true` 后出队 Outbox 的，重连后必须调用 `session.queue`（`queue.v1`）对账仍在收件箱的项，或保留未获 `user-message` 回执的挂起行，不可仅凭快照 `turns` 清空/标记失败。
3. 父子切换会话隔离：客户端必须按 `session.delta.sessionId === selectedSessionId` 过滤每条增量（桥的 `sessionId` 是产生该增量的订阅会话 id），并在异步快照落地前复核「当前选中会话 id + 发起代次/水位」：`lastSeq < sinceSeq` 或 `heldBaseline.seq !== sinceSeq` 或本地水位已越过 `lastSeq` 时不得硬合并（iOS `SessionStore` 已有部分守卫，Android 与重连路径须同构）。合并键用持久 `entry.seq`/`message.id`，不用数组下标。
4. 通知点击只导航：`approvalId`/`hostTag`/`url` 只用于定位会话与审批卡，手机必须重读 `approval.list`/`question.list`/快照事实后再展示可答状态，不得从 FCM/远程推送直接结算。

## 4. 验证与未验证边界

- 本机（Windows 11、Node v24.22.3、pnpm 11.24.0）已通过 `pnpm typecheck` 与 `pnpm test`（Vitest 全量），新增测试覆盖成功、能力未声明、未配对、端点未挂载、子代理越权/嵌套/过期血缘、非法参数、长度与字节预算上限、写操作 `service-unavailable` 单次不盲重试、快照响应先于缓冲增量且去重、FCM OAuth RSA 签名与 data-only 载荷与失效令牌清理、撤销不泄漏令牌且立即断连。
- `node scripts/verify-docs.mjs`（仓库文档门禁）通过，双语 README 签名与 `README.i18n.yaml` 哈希同步。
- 未在本机验证：macOS/iOS 编译与真机（iPhone 17）运行、真实在线 DSH 宿主端到端多子代理压测、真实 Firebase 服务账号与 APNs 密钥投递（FCM 测试用内存生成 RSA 密钥对验证签名并以 stub fetch 验证 HTTP 请求/响应，不触外网）。决策记录因 write scope 限制存放在本包 `.agents/notes/` 内而非仓库根 `.agents/notes/`。
