# Agent Note: Notification visibility, startup jitter filtering and identity-based done deduplication

Status: implemented

## Problem

`dsh-remote-bridge` 的回合结束告警会在用户正盯着该会话的聚焦窗口时响手机、在启动回放时再响、或对同一个已结束回合响两次。三个具体缺口造成了这一现象。

第一，`PushNotifier` 只有时间窗限流（`PUSH_DEDUPE_MS` 按会话+事件 30 秒、`PUSH_SESSION_INTERVAL_MS` 按会话 10 秒），没有信号判断可见且聚焦的主视图是否正在展示该会话；推送载荷已经按[中继 AEAD、推送最小化与默认拒绝审批](../architecture/2026-12-26-remote-bridge-relay-aead-push-approval-security.md)最小化，横幅只带 `DSH` 与深链，因此多余横幅纯粹是打扰。第二，`StandingWatchers`（`src/host/watchers.ts`，为有 Live Activity 卡的会话维持的长驻跟随流）读 `readFollowBaseline(first.value)` 只检查非空就丢掉 `baseline.cursor`，既不检查 `isSyncFollowFrame` 或对照水位过滤 `followEventSeq`，也不经 `shouldAnnounceTurnEnd`。与[远端同步对账账本](../architecture/2026-12-26-remote-sync-reconciliation-ledger.md)记录的 `connection.ts` `#drain` 不同，长驻 watcher 打开或重连时会把回放的 `turn/end` 帧当成新完成事件推送。第三，即便做了水位过滤，实时连接订阅与长驻 watcher 或静默门补发仍可能相隔超过 30 秒上报同一个逻辑回合完成，30 秒 `dedupeMs` 窗口已抓不住；而把窗口拉得更宽又会误杀紧跟着的真实下一个回合，这正是[远端同步对账账本](../architecture/2026-12-26-remote-sync-reconciliation-ledger.md)明确否决的做法。

alma 的 `notificationVisibility.ts` 与 `herdr/phone-alert-gate.ts`（`alma.md` §12）在聚焦窗口正看会话时不弹 toast，并做启动抖动过滤（20 秒）与重复 done 去重（60 秒）。本决策用宿主阅读确认事实与逻辑回合身份适配这两个想法，而不是按墙钟窗口抑制新回合。

## Decision

- **聚焦视图证据来自宿主 `sessionStatus` 阅读契约。** 纯模块 `packages/dsh-remote-bridge/src/core/session-view.ts` 在 `Map` 中为每个会话保存 `SessionViewState { completedTurn, readTurn }`。`applyReadingFrameToMap` 消费 `sessionStatus` 的 `follow` 帧（`{ type: 'baseline', items }` 与 `{ type: 'changed', state }`），对两个字段都做单调 `Math.max` 合并，旧基线绝不会让计数倒退。`isSessionViewedInFocusedWindow(state, baselineReady)` 仅在 `baselineReady` 为真、记录存在且 `state.completedTurn > 0 && state.readTurn >= state.completedTurn` 时为真。在宿主 `SessionStatusService`（`@deepseek-ai/dsh-client-ui-session-status`）中，`completedTurn` 随 `turn/end` 前进，而 `readTurn` 只通过 `mark(..., { type: 'acknowledge' | 'read' })` 前进，官方客户端只在 `document.visibilityState === 'visible' && document.hasFocus()`、该会话 `retainedBy.mainView > 0`、绑定 `openState` 为 `'open'` 且 `turn/end` 事件已加载进视图时，在其 `requestAnimationFrame` 确认路径里发送该 `mark`。因此 `readTurn` 追上新 `completedTurn` 是「可见聚焦窗口已渲染这次完成」的正向宿主确认证据。
- `SessionFocusTracker`（`src/host/session-focus.ts`）以可选方式绑定宿主服务、不加硬 `inject` 依赖：在 try/catch 中经 `ctx.get('sessionStatus')` 读取服务，且仅当 `follow` 是函数时用自己的 `AbortController` 消费 `service.follow(signal)`；同时在存在 `ctx.on` 时经 try/catch 订阅 `ctx.on('session/event', ...)`（返回注销函数时保留）监听 `turn/end` 并立即调 `noteSessionTurnEndInMap(map, session.id, turn)`。本地这次 `turn/end` 推进消除了与 `SessionStatusService.complete` 的监听器顺序竞态：新结束的 N+1 回合把本地 `completedTurn` 推到 N+1，而 `readTurn` 仍为 N，因此在确认到达前、哪怕 `sessionStatus` 还没发布更新，`isViewed` 也为 false。`tracker.isViewed` 在已销毁或首个有效基线到达前（`ready` 标志）恒返回 `false`。`dispose()` 中止 follow 控制器、有注销函数时移除监听器并清空 map。缺少 `sessionStatus` 服务或无 `follow` 时 tracker 保持未就绪且惰性（`isViewed` 恒为 `false`）。
- **`PushNotifier` 投递时闸。** `PushNotifierOptions` 新增可选 `startedAt`、`startupQuietMs` 与 `isViewed(sessionId)`（低层原语默认 `startupQuietMs` 为 `0`，未配置 notifier 保持旧行为，无 sender 的惰性 notifier 仍零次读取 `now()` 时钟）。`src/index.ts` 组合根构造 `PushNotifier` 时传入 `startedAt: pushStartedAt`（推送接线时捕获的一次 `Date.now()`）与 `startupQuietMs: PUSH_STARTUP_QUIET_MS`（`20_000`）。在 `#admit` 中，对 done 事件（`turn-end` 与 `turn-error`）专属的三项检查都在登记任何 `#dedupe`/`#sessions`/`#recent` 限流印记之前执行：
  1. `this.#isViewed(sessionId)`（内部 try/catch 包 `options.isViewed`，抛错返回 `false`——追踪器故障时倾向投递而非静默丢告警）返回 `true` -> 丢弃且不记限流印记。
  2. `startupMs > 0` 且 `now - startedAt < startupMs` -> 作为启动抖动丢弃且不记限流印记（`approval` 与 `question` 事件跳过这三项 done 专属检查，直接进入既有限流）。
  3. 基于 `notify(event, sessionId, onReport?, meta?)` 第 4 个可选参数 `meta?: PushSignalMeta`（`eventSeq?`、`turn?`，保留第 3 个 `onReport` 兼容）做 `pushSignalKey(sessionId, meta)` 身份去重。键在 `turn` 为有限数时优先取 `turn:<sessionId>:<turn>`，仅在没有 `turn` 时回退到有限 `eventSeq` 的 `seq:<sessionId>:<eventSeq>`；若已在有界 `#doneSignals`（`PUSH_DONE_SIGNAL_LIMIT = 512`，淘汰最老插入键）中则丢弃且不记限流印记。`#doneSignals` 只在事件真正放行时（与 `#dedupe.set` 同一块）写入键。
- 因为可见性在 `notify` 投递时刻（`PushNotifier.#admit` 内）判定，`TurnEndQuietGate` 持有的通知按投递时聚焦状态判断：门控的静默探测间隔（默认 5 秒）让可见聚焦窗口的 rAF + 网关往返确认有时间落盘，`TurnEndQuietGate`（`src/core/turn-end-quiet.ts`）现在把可选 `meta` 从 `noteTurnEnd` 经 `Waiting.meta` 透传到 `push.notify(..., undefined, waiting.meta)`，静默探测、Live Activity 结束卡与计时器行为均不变。被抑制的推送既不进 `sender.send` 也不调 `onReport`。
- **两个流消费方的源头水位与回合元数据。** `src/core/connection.ts` `#drain` 保持既有水位逻辑，把 `{ turn: turnNumberOfEventFrame(next.value), eventSeq }` 传入 `#announceTurnEnd`，由其转发给 `turnEndQuiet.noteTurnEnd` 与兜底 `push.notify`。`src/host/watchers.ts` 的 `StandingWatchers.#run` 现在对齐 `#drain` 闸：取 `baseline = readFollowBaseline(first.value)` 把 cursor 存入 `watermark`，对 `isSyncFollowFrame(next.value)` 和 `eventSeq <= watermarkBefore` 直接 `continue`，只在非回放事件 seq 上推进 `watermark`，并且仅在 `shouldAnnounceTurnEnd({ kind: delta.kind, isSync: false, eventSeq, watermark: watermarkBefore })` 为真时调 `#turnEnded`，传入 `{ turn: turnNumberOfEventFrame(next.value), eventSeq }`。非 `turn-end` 增量仍在 `isTurnStartDelta` 时调 `turnEndQuiet.noteTurnStarted`，`#turnEnded` 仍打相同的 `watcher turn-end session=...` 日志并无变化地调 `liveActivity.noteTurnEnd`。
- **APNs 设备端折叠 id。** `apnsCollapseIdOf(notification)`（`src/host/apns.ts`）对 `<st>:<s>` 做 SHA-256 取前 48 个 hex 字符加 `dsh.` 前缀（52 个 ASCII 字节，始终在 APNs 64 字节 `apns-collapse-id` 上限内）。`apnsRequestSpec(target, jwt, notification?)` 在传入 `notification` 时把 `apns-collapse-id` 加进请求头（两参数调用不加，保持旧调用不变），`ApnsSender.send` 传入自己的 `notification`，使同一 `(st, s)` 未投递的重复推送在 APNs 服务端折叠，而 `approval`（`st: 'approval'`）与 `turn-end`（`st: 'turn-end'`）绝不互相折叠。推送最小化保持不变：`buildPushNotification`、`PushNotification`（只有 `aps.alert.title`、无 `body`、无 `w`）、`noteSessions`（惰性空实现）与中继 `{event, sessionId}` 请求体均未改动。

## Testing

`packages/dsh-remote-bridge/tests/notification-visibility.spec.ts` 覆盖阅读真值表（基线就绪、无记录、`completedTurn === 0`、`readTurn < completedTurn`、已确认 `readTurn >= completedTurn`）、单调基线合并与本地 `session/event` 竞态防护、基于可控假 `sessionStatus.follow` 生成器加假 `ctx.on`/`ctx.get` 的 `SessionFocusTracker` 与 `dispose` 清理、聚焦视图抑制 `turn-end`/`turn-error` 而其他会话与 `approval` 仍投递、被抑制调用不记限流印记、带默认常量 `PUSH_STARTUP_QUIET_MS === 20_000` 的启动窗过滤与低层可选默认、`turn` 优先于 `eventSeq` 跨分钟身份去重且不同回合放行、`eventSeq` 回退与 600 回合下 512 条有界记忆、抛错 `isViewed` 倾向投递、假计时器下 `TurnEndQuietGate` 集成、`StandingWatchers` 跳过 `sync`/`seq <= cursor` 并把同一 turn 的两个 seq 去重，以及假 HTTP/2 会话上 `apnsCollapseIdOf` / `apnsRequestSpec` / 真实密钥 `ApnsSender.send` 请求头断言。

`dsh-remote-bridge` 全量 Vitest 套件（含未改源码期望的既有 `push.spec.ts`、`turn-end-quiet.spec.ts`、`watchers.spec.ts`、`relay.spec.ts` 与 `offline-claim.spec.ts`）全部通过。

## Alternatives considered

把 `PUSH_DEDUPE_MS` 拉宽到 60 秒或新增统一 60 秒 done 时间窗去重被否决：违背[远端同步对账账本](../architecture/2026-12-26-remote-sync-reconciliation-ledger.md)已记录的「真实第二回合可在任意去重窗口内结束」决策，也会误伤快速连续回合。身份去重以逻辑 `turn`（`eventSeq` 兜底）为键，只折叠同一完成的重复信号。

只要浏览器客户端在线或窗口聚焦就抑制 `approval` 与 `question` 推送的方案被否决：`approval` 与 `question` 是用户必须作答的动作请求（`hub.ts` 对提问/审批认领已有自己的 `hasLiveClient()` 在线判断），基于聚焦的 done 抑制严格只作用于 `turn-end` / `turn-error`，这道闸绝不藏起需要操作的通知。

只靠 `sessionStatus` 的 `changed` 帧拿 `completedTurn` 而不本地听 `session/event`，或每次按 `sessionStatus.records` 读一次被否决：两个插件之间监听器注册顺序不是契约，若推送与 `session/event` 同次触发且早于 `SessionStatusService.complete` 执行，会读到旧的 `{ completedTurn: N, readTurn: N }` 而误杀 N+1 回合。本地跟踪 `session/event` `turn/end` 让 `completedTurn` 在本 tracker 内同步推进，不受监听器顺序影响。

只在插件 Web 客户端加 `document.visibilityState` / `document.hasFocus` 检查来抑制客户端 toast 不够：在用户没看屏幕时真正响铃的通知产生于宿主 `PushNotifier` / `TurnEndQuietGate` / `StandingWatchers` 路径，而 `dsh-remote-bridge/src/client` 中并不存在插件自有的回合结束 Web toast 面。由官方 `sessionStatus` 确认支撑的宿主侧可见性抑制覆盖真实告警源，对直连 APNs 与中继两种推送通道都生效。

让 `PushNotifier` 在构造函数默认读 `this.#now()` 作为 `startedAt` 并默认 20 秒窗口的方案在跑既有测试后被否决：`relay.spec.ts` 断言无 sender 的惰性 notifier 读取时钟零次，且测限流窗口的低层调用方时钟常从 1,000 ms 之类小值起步。低层 `startupQuietMs` 默认 `0`，在 `src/index.ts` 组合接线处传 `startedAt: pushStartedAt` 与 `startupQuietMs: PUSH_STARTUP_QUIET_MS`，既保住惰性 notifier 契约又让生产开启启动抖动过滤。

## Consequences

- 在可见聚焦主视图里盯着某会话的用户，在客户端确认到达后不再收到该会话在此结束回合的手机推送横幅；看别的会话、窗口未聚焦或没有就绪 `sessionStatus` 基线的用户仍照常收到 done 推送。因为 `sessionStatus` 阅读记录是宿主级而非单设备级，本宿主上任何聚焦主视图确认了该回合都会抑制面向推送目标的 done 横幅（多客户端场景下，另一个查看者聚焦窗口的确认可能抑制手机横幅；这是有意接受的取舍，因为宿主阅读状态正是「完成已被看到」的官方共享事实）。
- 启动/重连回放噪音在两层独立下降：`StandingWatchers` 不宣告低于等于基线 cursor 或带 `sync: true` 的帧；组合根装配的 `PushNotifier` 在推送构造后最初 `PUSH_STARTUP_QUIET_MS`（20 秒）内丢弃 done 推送。这 20 秒内的真实 `approval` 或 `question` 完全不受影响。同一 `turn`（或 `eventSeq`）的重复 done 信号在有界 512 条身份 LRU 内跨时间窗抑制；超过 512 个不同回合完成后最老身份印记被淘汰，只剩既有限流兜底。
- Live Activity 卡片仍经 `liveActivity.noteTurnEnd` 在静默路径结束（包括推送横幅被可见性抑制的会话），锁屏状态不会卡在运行中。在投递前被抑制的通知不触发 `onReport`（与既有限流丢弃一致）。APNs `apns-collapse-id` 只折叠已排在苹果服务端的未投递通知，不增加载荷字段也不改客户端协议。
- 宿主同进程包需重新构建并重启 DSH 服务后生效（需要用户重启 DSH 服务后生效）；未修改 DSH 源码或运行中的服务。
