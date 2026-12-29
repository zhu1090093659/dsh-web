# Agent Note: 子代理寻址与重连同步缺陷及看板模型选择失败修复

Status: implemented

## Problem

minor 23 联调中确认了三组用户可见缺陷并定位到具体的宿主/桥/看板代码路径。第一，打开子代理对话（尤其是子代理多、子会话已归档或嵌套孙代理时）一直转圈直到超时，且会话内发消息被宿主子代理归属围栏拒绝。第二，主代理会话断线重连后，消息排布和已发送/未发送状态与宿主不一致。第三，手机看板模型选择器拿到空目录，只改模型清空了推理强度，显式钉住的模型被 `selectModel` 拒绝后静默改用默认模型运行，并发客户端写或回滚还会丢修改。修复必须保持协议 v1 方法名不变、宿主为事实源且不引入无界重试。

## Decision

- **归档过滤前记录血缘 + 会话头回退**：桥 `#rememberRawLineage` 在过滤归档行之前从全部原始 `session/list` 项记录 `origin:"subagent"` 父链接，并在每次成功名册读取后立即更新血缘状态。子会话不在 `session.list` 时，`lineageOf` 读取真实宿主会话头（先在线 `ctx.sessions.get(id).header`，再冷会话 `sessionPersistence.stat(id).header`，带 5 s 超时），只在 `header.origin === "subagent"` 时提取 `parentSessionId`，避免把 rewind/fork 分支误判成子代理。
- **子代理 `SessionAddress`、有界重试与祖先授权**：宿主 `session/follow` 与 `session/events` 要求 `{kind:"subagent", parentSessionId, childSessionId}`（`header.parentSession` 必须一致）。普通 `kind:"session"` 地址被拒 `session/agent-busy` 时桥只重试一次 `subagent` 地址；被拒 `subagent/unauthorized` 时重查血缘且仅当父 id 确实变化才重试。`#unfollowable` 沿嵌套祖先链向上走（最多 32 层、防环）直到找到已授权或宿主确认的根会话，否则回 `session-not-followable`。`#ensureSubscription` 比较 `SessionAddress` 并中止旧订阅，`#drain` 每次 `await iterator.next()` 后确认未中止且仍是当前订阅再发出。
- **子代理 prompt/interrupt 与模型路由**：宿主通用 `session/prompt` 拒绝 `origin:"subagent"` 会话（admission 前 `session/agent-busy` 归属围栏）。桥把已知子代理 prompt 路由到 `subagents/prompt`（平铺 `{requestId, childSessionId, delivery, content, clientTimeZone?}`，仅文本与图像部分，带文件回执回 `invalid-args`），返回 `{accepted:true, messageId?}`；未知会话在 `session/agent-busy` 且头部血缘确认后用同一 `requestId` 回退一次。`session.interrupt` 路由到 `subagents/interruptByUser`（`{childSessionId}`），未知/冷会话在 `session/cancel` 返回 `session/agent-busy` 或 `session/not-found` 时经 `#parentOf(..., true)` 复核血缘后才回退。子代理 `session.setModel`/`session.setEffort` 单次调用 `subagents/selectModelByUser`（`{request:{childSessionId, provider, model, reasoningEffort?}}`），仅在 RPC 成功且回执有效后写入 effort 偏好。这些子代理写均为单次尝试，绝不盲重试。
- **快照先于增量与 `seq` 锚点**：连接上 `session.snapshot` 在途期间，该会话在线 `session.delta` 先缓冲（最多 4096 条带 `eventSeq`，超限强制释放），待快照响应帧写出后再发出；成功快照释放时丢弃 `eventSeq <= lastSeq` 的持久增量。`turnsOfRecords` 按 `seq` 稳定排序、`seenSeq` 去重，并把非完整回合的窗口切片锚定到首条真实 entry `seq` 而非 `0`；`pageTurns` 与 `turnsAbove` 同样按 `seq` 去重。既有 `hasMore` 分页语义不变。
- **收件箱 `accepted` 与持久 `user/message` 的区别**：宿主 `session.prompt` 在提示进入 agent 收件箱（`agent/inbox/spliced`）时即回 `accepted:true`，早于循环写入 `user/message`。客户端必须在 Outbox 重试间保持同一 `requestId`，按 `optimisticId === requestId`（`source.rpcId`）认领回执，在 `reset` 快照中保留已 accepted 未回声行并去掉 `turns` 已含的 `rpcId`，桥在 `session.queue` 投影可选非空 `rpcId`（≤200 字符），客户端在 `queue.v1` 下只按非空 `rpcId == requestId` 精确对账（绝不按文本匹配，命中项不重发），并严格按顶层 `sessionId` 与本地水位守卫增量/快照合并。只有确定 `not_sent` 的写才允许补发。
- **看板 options 双目录与 patch 省略/null 规则**：`dsh-task-board-remote` 的 `board.options`（`src/core/methods.ts`）现返回 `{catalog, verification:{catalog}, meta}`，顶层 `catalog` 与 `verification.catalog` 指向同一目录对象（§12.3 读法与旧顶层读法同时可用）；`meta` 只带已定义的 `sessionDefaultPermission`、`cardDefaults`、`maxSubtaskDepth` 键。任务 update patch（`dsh-task-board`）对 `model`/`reasoningEffort`/`workspaceId`/`mode` 省略即保留、`""`/`null` 即清除（清 `model` 不清已存 `reasoningEffort`），非字符串非 null 类型仍严格拒绝。
- **显式模型拒绝在 Prompt 前失败关闭**：在 `dsh-task-board` `host-runner.ts` 的 `pinAndPrompt` 中，卡片显式钉住 `task.model` 时 `session/selectModel` 的任何失败都会抛 `ModelSelectionError`（`code = "model-selection-failed"`）并在 Prompt 入队前终止 launch。`host-service.ts` 经 `ledger.settle` 单次结算为 `result:"failed"`、失败列、`endedAt` 及 `errorCode:"model-selection-failed"`（保留在 `tasks[].executions[]`、账本与导出投影中）。只有未钉模型的卡片才允许回退会话/宿主默认模型；仅钉档位的确认拒绝仍失败关闭。会话选模型且任务未覆盖 effort 时，若目标模型声明支持，runner 保留会话 `modelSelection`（`next ?? lastUsed`）的既有档位；任务显式模型+档位 override 跳过投影读取直接重断言。
- **异步失败可见性与手机端看板修复**：`board.apply` 的 run/rerun 仍是异步启动，最初返回 running 快照（`sessionId` 可能在 `selectModel` 完成前已通过 `onSession` 绑定），所以客户端必须通过 `board.changed` / `board.snapshot`（`executions[].errorCode`/`error`/`result`）观察 `model-selection-failed`，不能把当次同步 ok 或已绑定 `sessionId` 当成功。手机端只改模型时发 `model:"<group.id>/<model.id>"` 不带 `reasoningEffort`，优先读非空顶层 `catalog` 再回退 `verification.catalog`，并把 null 目录当作由宿主裁决而非空白名单。iOS 用 FIFO `writeQueue` 串行写并做 `.update` 乐观投影；Android 投影 `.update`、按快照实例与 revision 回滚、在 `refreshMutex` 下串行 `catchUp`，并在 apply 应答缺 `token` 时保留 `adoptedToken`。

## Alternatives considered

- **要求客户端在 `session.snapshot` 与 `session.prompt` 中传 `parentSessionId` 或 `SessionAddress`**：落选。这会改变冻结的客户端请求形状，迫使未升级手机无法打开子代理；桥侧血缘解析与 `lineageOf` 会话头回退不改线缆契约。
- **盲目重试 `session/follow` 或 `subagents/prompt` 直到成功**：落选。对不变的越权地址重试会死循环并冲击准入围栏；只对修正后的父血缘或有界归属围栏回退重试一次。
- **重连时丢弃所有乐观/挂起行只渲染快照 `turns`**：落选。`accepted:true` 早于 `user/message`，尚在收件箱的已 accepted 提示会先消失后又重复出现。`optimisticId` 认领加 `session.queue` 对账能正确处理收件箱窗口。
- **显式模型钉住失败时回退默认模型保证任务跑下去**：落选。它会在用户未要求的模型上静默执行任务并掩盖宿主拒绝；以稳定 `errorCode` 失败可审计且绝不发出错误模型的 prompt。
- **为看板改动把 `MINOR` 升到 24**：落选。看板方法由 `dsh-task-board-remote` 在 `board.v1` 下挂载，新增的 options/patch 键不需要桥 minor 号递增；`minor` 保持 23。

## Consequences

- **已运行命令与结果（Windows 11）**：在 `dsh-web` 中，`dsh-remote-bridge` `pnpm run typecheck` + `vitest run` 通过（100 个文件、1353 passed / 6 skipped（补齐队列 `rpcId`、`subagents/selectModelByUser` 与中继元数据白名单测试后复跑），含 `tests/subagent-reconnect.spec.ts` 对冷/归档/嵌套血缘、越权父重查、过期地址重建、子代理 prompt/interrupt 路由、快照先于增量与 `seq` 去重/锚点的测试）；`dsh-task-board` typecheck + 测试通过（129 个文件通过 / 1 跳过，1449 passed / 1 skipped，含 `reasoning-effort-runner.spec.ts`、`reasoning-effort-service.spec.ts` 与 `reasoning-effort.spec.ts`）；`dsh-task-board-remote` typecheck + 测试通过（5 个文件、44 passed）。包 README 三件套与哈希通过 `node scripts/verify-docs.mjs`。
- **与本修复配套的跨仓客户端改动**：Whale Android 单测通过（71 套件、477 测试、0 失败）且 `assembleDebug` 成功。Whale 仓的 iOS `BoardStoreTests`、`ComposerOpsV23Tests` 与 `SessionOpsCoreTests` 已新增/更新，但本机 Windows 无 Swift 工具链与 Xcode，未执行。
- **未验证与剩余限制**：无物理 iPhone 17 或 Android 真机验收；未在运行中的 DSH 守护进程上做大量嵌套子代理频繁重连压测；`board.options` 的 `verification` 只含 `catalog`（不含 `settings`/`contract`）；`board.apply` run/rerun 的模型拒绝通过后续快照异步呈现，而不是在首次 RPC 响应中同步报错。
