# Agent Note: minor 23 移动 Agent 运维台、双向终端桥接与推送偏好

Status: implemented

## Problem

Whale iOS 与 Android 客户端需要从手机上操作后台 Job、定时任务、工作区文件、宿主交互终端、消息队列、全局搜索与文件提示词，并管理推送偏好、设备吊销与宿主就绪度。协议 v1 冻结信封（`PROTO = 1`、`/ios/v1`、内层帧 10 MiB 上限）必须保持不变，且事实源与权限裁决必须始终留在宿主而不是桥或手机。交互终端还有额外约束：桥不得引入 `node-pty` 或自行启动 shell，终端输出绝不广播给其它手机，重连或分离也绝不重放按键。

## Decision

- **单批 minor 23 与严格能力门控**：`MINOR` 保持 `23`（此前已因 FCM 从 22 升到 23），`PROTO` 保持 `1`。`SERVED_CAPABILITIES` 从 24 扩到 40 项：15 个能力名经 `METHOD_CAPABILITY` 门控 38 个新方法（29 个非终端 + 9 个终端方法），`push.fcm.v1` 只门控 `push.register` 的 `platform:"android"` 形态，而 `push.v1` 门控 `push.register` 方法本身。`METHOD_CAPABILITY` 检查早于 `unpaired` 检查，未声明能力的调用零宿主 RPC 回 `unknown-method`，已声明未配对回 `unpaired`。
- **真实宿主 Remote 端点与精确 `WIRE_TABLE` 键**：`OpsService`（`src/core/ops.ts`）只转发真实 `typert` 端点（`job/follow`、`job/kill`、全部九个 `schedule/*` 方法、`session/state`、`session/updateQueue`、`session/resumeQueue`、`session/searchStream`、`fileReferences/list`、`fileUploads/upload`、`workspaceFiles/*`、`pluginInventory/list`）。线缆键严格匹配 `TYPERT.invocations` 描述符（`workspaceFiles` 平铺 `workspaceFileScopeId`、`location` 与 `range`/`options`/`request`；`fileUploads` 为 `{agentId, request}`）。桥绝不把缺失的 `workspaceFileScopeId` 回退成 `sessionId`，会话范围预检拒绝越权 scope 并回 `session-not-followable`。
- **宿主域可用性与错误码透传**：`host.readiness` 只查 Typert 端点描述符（`ctx.typert.local.get`）而不调用业务方法，如实返回各域标志（默认 web profile 常未挂载 `schedule`，此时相关方法回 `schedule-unavailable`）。域不可用映射到稳定的 `*-unavailable` 错误码供客户端单域降级；宿主业务错误码（`schedule_conflict`、`job/not-found`、`workspace-file/outside-workspace` 等）原码透传，客户端同时识别 RPC 错误码与正文中的 `schedule_conflict`。
- **写操作单次调用与有界游标流**：写方法（`jobs.kill`、`session.queue.update`、`session.queue.resume`、`session.fileStage`、`subagents/prompt` 与 schedule 写方法）遇 `service-unavailable` 只做一次 `gateway.invoke` 绝不盲重试。普通 `session/prompt` 保留既有有界重试，因为宿主对 `requestId` 做持久去重（`hasPromptRequest`）且桥有 `#receipts` 缓存。`jobs.output` 在终态状态帧、字节预算（默认 64 KiB、上限 256 KiB）或 250 ms 静默窗口（首帧 5 s 上限）到达即中止 `job/follow` 并返回精确字节偏移 `next`。`schedule.changed` 是 100 ms 合并、`schedule.v1` 门控的重读提示。
- **`gateway.stream` 全双工终端**：`terminal.ts` 调用 `terminalController` 端点并以每附件 256 KiB 有界 `uplink` 队列与 `uplinkWindow: {maxBytes: 262144, frameOverheadBytes: 64}` 调 `gateway.stream`；宿主输入 sequence 按附件从 1 连续分配，可选客户端 `sequence` 单调去重（`<= lastClientSequence` 回 `duplicate:true`），`ack` 回显 `clientSequence`。入队前按 `terminal/environment` 限额校验，且校验 + 令牌扣减 + 分配序号 + 入队之间零 `await`。每连接令牌桶（命令 120/60、字节 256 KiB/128 KiB）与 16 附件上限限制滥用。
- **生命周期与保密不变量**：`terminal.frame` 只发给拥有附件的连接绝不广播。`detach`、断线与同 id 重 attach 只 abort 附件流并关闭 uplink，丢弃未读输入不重放且不调 `terminal/close`；只有 `close` 杀宿主进程。重连靠宿主新 `snapshot` 恢复屏幕。每次 `await iterator.next()` 后泵都检查未中止且仍是当前附件再发。输入、屏幕与输出正文绝不写日志。`host.readiness` 非激活；`devices.list` 剥离令牌/哈希/授权码；`devices.revoke` 先删名册行，再以关闭码 `1008` 仅关闭被撤销设备的连接。只有调用方设备 ID 与被撤销 ID 相同时，才安排在应答写出后关闭调用连接；该设备的其余连接立即关闭。
- **推送策略、载荷元数据与通知边界**：每台设备行持久化 `pushPrefs`（`tier`、最多 512 条/每项 200 字符的 `mutedSessions`、带可选 IANA `timeZone` 的 `quietHours`）。在调用任何发送器前，`mutedSessions` 屏蔽全部事件，`quietHours` 与 `tier:"decisions"` 只屏蔽 `turn-end`/`turn-error`（绝不屏蔽 `approval`/`question`）。`PlatformPushSender` 把每个令牌只发给 FCM（直连 HTTP v1 data-only，凭据读 `DSH_REMOTE_BRIDGE_FCM_*` 环境变量，或走中继）或 APNs/中继，失效 FCM 令牌（`UNREGISTERED`/`NOT_FOUND`）移除登记。推送 `url` 保持 `whale://session/<id>`；桥直连 APNs 携带非空顶层 `hostTag`/`approvalId`/`questionKey` 与 `aps.category`，桥 FCM `data` 补字符串 `questionKey`/`category`，桥 `RelaySender` POST 发送 `{event, sessionId, hostTag?, approvalId?, questionKey?, category?}`（顶层 `category`，取代旧两键中继请求体）。Whale Server `/v1/push/relay` 已实现元数据白名单（`hostTag` ≤128、`approvalId` ≤200、`questionKey` ≤512、`category` ≤48 UTF-8 字节，非字符串、空串、超长或含控制字符的字段逐个丢弃）并重建 APNs/FCM 元数据。客户端横幅点击只导航，按钮结算审批必须先有确切 `approvalId` 并在持久连接上经 `approval.list` 对账；若实际收到的通知仍缺 `approvalId`，按钮安全失败。

## Alternatives considered

- **在桥内引入 `node-pty` 或直接启动 shell**：落选。这会绕过 `terminalController` 的归属、工作区范围与 `handBack` 语义，引入原生依赖，并把 shell 生命周期放到宿主管理之外。
- **像普通会话主题一样广播 `terminal.frame`**：落选。终端屏幕含敏感状态且附件绑定单条连接；广播会把 shell 泄露给其它已配对手机并混淆不同附件的流。
- **重连或 `service-unavailable` 时自动重放终端输入缓冲或 `jobs.kill`**：落选。断线后 PTY 是否已消费字节不可知，非幂等写可能执行两次。客户端改为接收新 `snapshot` 与明确的输入失败提示。
- **所有写方法遇 `gateway/service-unavailable` 都重试**：落选。只有 `session/prompt` 有宿主持久 `requestId` 去重保证，对 kill/队列/调度/上传盲重试会重复施加已提交副作用。
- **把 `hostId` 写进桥推送 `url` 的查询串**：落选。`hostId` 是手机本地账本标识，宿主并不共享，且 Android 会话深链校验拒绝冻结 `url` 中出现 `?`。客户端在本地补 `hostId`/`aid`，用 `hostTag` 做宿主到本地账本的映射。

## Consequences

- **本机已验证（Windows 11、Node v24.22.3、pnpm 11.24.0）**：`dsh-remote-bridge` 的 `pnpm run typecheck` 与 `pnpm run test` 通过（100 个测试文件、1353 passed / 6 skipped），覆盖能力门控先于配对检查、精确 `WIRE_TABLE` 参数、用内存密钥与 stub fetch 验证 FCM OAuth RSA 签名和 data-only 载荷、推送偏好过滤、吊销关连接、终端背压/限额/去重/detach 与 close 区分/伪会话清理，以及桥子代理与重连修复。桥相关包 README 与 `README.i18n.yaml` 哈希通过 `node scripts/verify-docs.mjs`。
- **客户端行为边界**：本决策交付桥侧面；Whale iOS 与 Android 客户端各自落实 Outbox/队列对账、精确 aid 推送结算与终端输入不重放。Android 切机有意先退役目标池 socket 再连新主 socket，在桥上产生真实的 `pairedClients == 0` 审批撤回窗口，iOS 的 socket 移交方案则无此窗口。
- **未验证**：macOS/iOS 编译与物理 iPhone 17 / Android 真机运行；真实多客户端宿主上的 PTY 交互；真实 Firebase 服务账号或 APNs 密钥投递；挂载 schedule 插件 profile 上的真实定时执行；以及公网账号服务是否已部署已交付的元数据白名单版本并经其完成真实 APNs/FCM 端到端投递。
