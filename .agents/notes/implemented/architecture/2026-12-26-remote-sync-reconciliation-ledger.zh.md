# Agent Note: 用墓碑、水位与消失守卫对账远端同步状态

Status: implemented

## Problem

dsh-web 有三条向客户端推送增量状态的同步面：`dsh-remote-bridge`（`/ios/v1` 上的 `session.snapshot`、`session.list` 与 `session.delta`）、`dsh-task-board-remote`（`board.snapshot`、`board.apply` 与 `board.changed`）以及 `team-hub`（`since_seq` 重放、`resync_required` 以及收件箱与动态流的 REST 快照）。它们都把四种相互竞争的数据源混在一起：流式 live 写入、全量或增量拉取基线、只带 revision 的缓存通知，以及服务端应答前就插入的乐观行。

这正是 alma 在 `threadStateLedger.ts` 及其复盘中记录的故障家族：早于 live write 发起的拉取删掉了它根本不包含的新行；重连重放了 `turn/end` 记录并再次触发「回合完成」推送；乐观占位行被换成新 `id` 的服务端真行后丢掉列表 key；最近还在 live 更新的行无墓碑地消失，不重载就回不来。

## Decision

`packages/dsh-remote-bridge/src/core/reconcile.ts` 是 TypeScript 侧的唯一规则事实源，对外提供以显式时间戳和 Map 入参的纯函数，以及带四个有界 Map（`liveWrites`、`tombstones`、`pathDropped`、`pendingReplacements`，各按插入序上限 1000 条）的有状态 `RowLedger` 包装：

- `reconcileSnapshot(prev, snapshot, { requestedAt, liveWrites, tombstones })` 只允许删除有墓碑的行，或最后一次 live write 早于等于 `requestedAt` 的行（`liveTime > requestedAt` 保留 live 新副本），其余一律 merge-only：未删墓碑的快照行按快照顺序排列，未被认领的乐观占位保留（除非被 `optimisticId` 认领或被已占用的 `slotId` 取代），被快照漏掉的 live 行插回 `prev` 中排在它后面且仍在列表里的第一行之前（`mergeHeldRow`），绝不盲目追加到更新的回复之后。服务端权威删除放入 `dropped` 返回，`RowLedger` 将其记入 `pathDropped` 供守卫豁免。
- `applyCacheMetadata(prevRows, cachedRows, tombstones)` 在有 live 状态时原样返回 `prevRows`（同一数组引用，绝不碰消息数组），仅在无 live 状态时从 `cachedRows` 滤掉墓碑。`decideSnapshotApplication` 与 `isGenuineFetch` 固定折叠优先级：围栏之后发起且未应用过的真 fetch（`requestedAt > entryFence` 且 `requestedAt !== lastAppliedRequestedAt`）走 reconcile；否则无 live 状态且非本导航认领的握手直接 block；其余只改元数据。
- `uiRowKey(row)` 取 `optimisticId ?? id`。`mergeLiveRow` 依次按 `id`、回传的 `optimisticId`、`depth` 加非空 `role` 都相同的位置兜底（同 depth 不同 role 绝不吞行）认领占位行，最后对替换同 `slotId` 的旧版本做向后截断并返回被截掉的尾部 id。在占位槽位替换时即使服务端行没带 `optimisticId`，也会通过 `withUiKey` 保住占位的 UI key。
- `reconcileResetBaseline` 把 reset 基线与回合结束分开：先对基线行减去全部墓碑（含 `buffered` 里的墓碑增量），再按 `seq` 升序用 `mergeLiveRow` 合入 `seq > baselineWatermark` 的非墓碑行，返回 `watermark = max(prevWatermark, baselineWatermark, ...已消费的基线后 seq)`，迟到的旧基线绝不会把水位倒退。`shouldAnnounceTurnEnd` 只在非同步 `turn-end` 且 `seq` 高于水位（两者都存在时）返回 `true`。
- `applyVanishGuard` 只检查有 `liveWrites` 时间戳且满足 `now - liveTime < 600_000`（`VANISH_GUARD_WINDOW_MS`）的非乐观行，豁免仍在 `next` 中的行（按 `id` 或 `uiRowKey`）、`slotId` 已在 `next` 被占用的行（槽位连续）、墓碑、`pathDropped` 以及 300,000 ms（`PENDING_REPLACEMENT_TTL_MS`）内的在途替换。丢失行按原相对位置恢复，并向注入的 `report` 回调及返回值 `telemetry` 发出 `{ event: "thread_messages_vanish_guard_triggered", ids, count, at }`。

桥运行时在三个落点使用这些规则。`connection.ts` 中每个 `Subscription` 带 `watermark`，以开帧基线 `cursor` 初始化；`#drain` 在 `deltaOfFollowFrame` 之前跳过带 `sync: true` 的跟随帧和 `seq <= watermark` 的事件帧，并用 `shouldAnnounceTurnEnd` 门控 `#announceTurnEnd`，因此重放或同步 `turn/end` 既不发出 `session.delta` 也不触发推送、Live Activity 或 `TurnEndQuietGate`。`StandingWatchers`（`src/host/watchers.ts`）在调用 `#turnEnded` 前执行相同的 `isSyncFollowFrame` 跳过与基线 `cursor` 水位过滤（`followEventSeq` / `shouldAnnounceTurnEnd`），使长驻卡片流在打开或重连时不再宣告回放或同步的 `turn/end` 帧；`connection.ts` 与 `watchers.ts` 也把 `{ turn, eventSeq }` 元数据传给 `TurnEndQuietGate` 与 `PushNotifier` 做[按身份去重 done](../feature/2026-12-26-notification-visibility-and-done-hygiene.md)。`dsh-frames.ts` 给 `user-message` delta 增加可选 `optimisticId`，取自 `UserMessage.source.rpcId`（宿主 session controller 在接收 prompt 时持久化的 `requestId`）。`RemoteBridgeDeltas.reconcile` 暴露 `remoteReconcileSeat`，由 `connection.ts` 作为 `RemoteBridgeCall.reconcile` 传给扩展方法，扩展插件按结构消费。

`dsh-task-board-remote` 以结构类型 `ReconcileSeatFace` 在 `BoardCall.reconcile` 上镜像该座位（沿用 `deltas?: DeltaSeatFace` 模式，无跨包运行时 import）。`src/core/changes.ts` 提供 `foldBoardSnapshotAnswer`（delta `removed` id 并入 `tombstones`，delta 合并保留 `requestedAt` 之后的 live 新副本，reset 经 `reconcileSnapshot` 对账并把 `dropped` 并入 `pathDropped`，`watermark` 不低于已有 `revision`）和 `claimAppliedBoardRow`。`src/core/methods.ts` 的 `board.apply` 成功应答回传 `requestId`、可选 `optimisticId`（来自远端信封）和可选 `rowId`（`action.id` 或 `action.taskId`），不把 `optimisticId` 传进宿主 action 或其幂等指纹。

`team-hub/go/internal/hub/reconcile.go` 以同构 Go 实现同一套规则（`RowTraits[T]` 访问器、纯 `*Rows` 函数以及带 `ledgerStampMap` 有界表的 `ReconcileLedger[T]`）。`channel.go` 把重连判定抽成纯函数 `PlanChannelResume`（分支与原先四条完全一致），给补帧重放编码附加 `"sync": true`（`encodeReplayFrame`），给 `resync_required` 附加 `"sync": true`，并提供 fail-closed 的 `IsSyncChannelFrame`（非法字节、非 `event` 帧和 `sync: true` 帧一律按非实时处理）。`feeds.go` 新增 `ReconcileInboxSnapshot`（按客户端账本对账 `GetInbox` 各列表，使已读 mention 或撤回/过期问题的墓碑与 `requestedAt` 后的 live write 不被旧快照覆盖）和 `MergeActivityRows`（对只追加的审计页按 `ID` merge-only，并按 `created_at DESC, id DESC` 排序去重）。

## Wire compatibility

既有应答与推送形状保持不变。`session.snapshot` 字节形状不变（`mode`、`reset` 只在原有分支出现），`board.snapshot` 保持 [board reset frame budget](../bug-fix/2026-12-25-board-reset-frame-budget.md) 规定的 `tasks`/`snapshot` 单份规则，`board.changed` 仍只广播 `{ revision }`，延续 [task board on the remote surface](./2026-10-17-task-board-on-the-remote-surface.md)。所有线上改动都只是新增可选键：`user-message.optimisticId`、`board.apply` 关联回传键以及 team-hub 的 `"sync": true`。`dsh-task-board-team` 的 `readServerFrame` 忽略未知键，因此现有宿主解析重放与重同步帧的行为不变。

跨语言真值表放在 `team-hub/contract/reconcile-truth-table.json`（TS Vitest 与 Go 测试读同一文件，断言完全一致的期望 id、UI key、槽位、水位、删除与遥测）。文件刻意不带 `interface` 字段，因此 `dsh-task-board-team` 的 `loadContractSamples` 会跳过它，而 `ws-events.json` 与 `ws-handshake.json` 仍是仅有的按文件名读取的目录样本。

## Testing

`packages/dsh-remote-bridge/tests/reconcile-ledger.spec.ts` 用 JSON 真值表全部分节同时验证纯函数与 `RowLedger`，并覆盖有界淘汰、冻结输入不可变以及基于 `shared/testing/pbt.ts` 的 300 次删除凭证与不复活属性测试。`snapshot-since.spec.ts` 与 `delta.spec.ts` 在 `ControllableStream` 与记录型推送/活动 sink 上固定桥连接行为：`cursor` 及以下的 reset 基线、`turn/end` 重放帧和 `sync: true` 帧不产生 `turn-end` delta 或通知，高于水位的真实 `turn/end` 恰好产生一次，`rpcId` 在 `user-message` delta 上成为 `optimisticId`。`dsh-task-board-remote` 测试用真实 `RemoteBridgeDeltas` 窗口验证 `foldBoardSnapshotAnswer` 并验证 `claimAppliedBoardRow` 的重放关联。`team-hub/go/internal/hub/reconcile_test.go` 在纯函数与有状态 Go 账本上用同一 JSON 真值表执行 `TestReconcileTruthTableSharedJSON`，在真实 WebSocket 上断言重放帧与 `resync_required` 的 `sync` 标记，并在真实 SQLite 的 `GetInbox`、`MarkMentionRead`、`ListActivityFeed` 上验证收件箱与动态流对账。

## Alternatives considered

曾考虑在 `session.snapshot` 或 `board.snapshot` 应答里新增墓碑数组和 `requestedAt` 字段，未采用：协议 v1 应答字节被字节长度断言与 `toEqual` 固定，且已被已发布的手机客户端消费；本地对账规则完全可以直接用现有 `lastSeq`、`revision` 与 `removed` 在客户端侧完成，无需改线上形状。

曾考虑把 TS 台账放进 `shared/` 并加入 `scripts/sync-shared.mjs`，或让 `dsh-task-board-remote` 源码直接 import `../../dsh-remote-bridge/src/core/reconcile.ts`，未采用：`dsh-task-board-remote` 的 `tsconfig.build.json` 设定 `rootDir: "src"`，跨包 `src/` import 会让声明构建失败；改 `sync-shared` 清单与副本计数门禁又会与并行的共享 fixture 改动争抢同一批文件。通过结构 `reconcile` 座位传递纯函数复用了现有 `deltas` 座位的模式，零运行时耦合。

曾考虑只用 `id` 作列表 key，或干脆去掉位置兜底，未采用：服务端真行有新 `id`，按 `id` 作 key 会在替换时重挂气泡；而不校验 role 的 depth-only 匹配会在 assistant 行落在同一 depth 时吞掉 user 占位。`optimisticId ?? id` 加 `optimisticId` 认领加 role 约束的 depth 兜底同时避开两者。

曾考虑按会话 id 或固定时间窗口去重 turn-end 通知而不是按序列水位过滤，未采用：真实的第二轮完全可能落在任何去重时间窗内，而 `seq <= baseline.cursor` 恰好只命中基线已经覆盖的事件。（后续工作保持该规则不变，只对*同一个*完成的逻辑 `turn` / `eventSeq` 身份做跨窗口去重，并在组合根对 done 推送加 20 秒启动抖动窗口，绝不把新回合的时间窗拉宽；见[通知可见性与 done 卫生](../feature/2026-12-26-notification-visibility-and-done-hygiene.md)。）

## Consequences

重新构建的 `dsh-remote-bridge` 与 `dsh-task-board-remote` 需要在运行中的宿主里重载（进程内宿主包需要用户重启 DSH 服务后生效），配对手机才会看到 `user-message` 上的 `optimisticId`、按水位过滤的跟随增量以及 `board.apply` 的关联回传。忽略未知键的旧手机行为不变。

忽略 `sync` 的旧 `team-hub` 消费者维持原行为；希望抑制补帧期间实时副作用的客户端可用 `IsSyncChannelFrame`（或 JSON `sync` 字段）过滤，`dsh-task-board-team` 宿主侧是否消费该标记属于其本包决策。账本各 Map 上限 1000 条，在途替换豁免 5 分钟后过期，因此被淘汰的古老 live 记录交给后续权威快照裁决，而不会被守卫永久复活。
