# Agent Note: Tool output overflow pointers, toolCallId-bounded spill retention and latest-only frame coalescing

Status: implemented

## Problem

`dsh-ssh` 与 `dsh-browser-view` 的长工具输出和流式浏览器帧在四处泄漏上下文或宿主内存。第一，`connection-pool.ts` 的 `execCommand` 在 2 MiB 引擎上限后停止追加并写入文本标记，却不暴露程序可读的标记位，`stream-exec.ts` 的 `execStreamCommand` 超过 `maxStdoutBytes` / `maxStderrBytes` 后直接丢字节，只给一个布尔 `truncated`；被丢字节没有写到任何地方，模型既看不到大部分长输出也无法找回。第二，`ssh_exec` 把引擎捕获的 `stdout` 和 `stderr` 字符串（各可达 2 MiB）直接放进 canonical `value` 和渲染 `content`，`ssh_cluster` 把每台主机完整 stdout/stderr 放进 canonical `value`。第三，`browser_evaluate` 在 `max_chars` 处截断并永久丢弃尾部，`browser_snapshot` 则可能把数千个语义节点连同 `delta` 序列化成数 MB 的模型 JSON。第四，`BrowserViewService.broadcast` 把投屏 JPEG `frame` 事件直接扇出到每个 WebSocket sink，既不合并也不看 `bufferedAmount`，慢面板会在队列里无界堆积帧。

alma 的 `overflowStore.ts` 与 `tool-output-clearing.ts`（`alma.md` §7）把阈值截断、overflow 文件指针与按 `toolCallId` 边界保留最新 N 条的清理配对，其 `coalesceStream.ts`（`alma.md` §12）在背压下只把最新流式快照交给消费者。

## Decision

- **私有懒加载 overflow 存储与按 `toolCallId` 组原子清理。** `packages/dsh-ssh/src/engine/overflow-store.ts` 与 `packages/dsh-browser-view/src/host/overflow-store.ts` 各自持有包内 `OverflowStore`（不经 `shared/` 同步）。构造时不触碰文件系统路径，只注册一个 `process.once('exit')` 钩子。首次写入时，未传 `dir` 选项则在 `os.tmpdir()` 下创建私有 `mkdtemp` 目录（`0700`）（传入的 `dir` 直接复用且 `dispose` 绝不 `rmdir`），文件通过 `writeFileSync` 或懒打开 `openSync` + `writeSync` + `closeSync` 句柄（`openSpill` -> `SpillHandle`）以独占 `flag: 'wx'` 和 `0600` 权限写入。文件名使用清洗后的标签（`[^a-zA-Z0-9_-]` 折叠为 `-`，最长 48 字符）、序号和随机 hex 后缀——绝不把原始 `toolCallId` 或主机别名当路径。
- 非空 `toolCallId` 写入的每个条目都归入该 `toolCallId` 组，并把该组移到插入有序 `Map` 的最新端（最久未写的在最前）；不带 `toolCallId` 的调用各自成匿名组。`prune` 调用纯函数 `planToolCallGroupCleanup(groups, { keepToolCalls, minClearBytes })`：保留最新 `keepToolCalls`（默认 `DEFAULT_KEEP_TOOL_CALLS = 3`，下限钳到 1）个完整分组，把每个过期分组的全部文件从磁盘和索引一起删除——绝不把同一组拆散只删一部分 stdout/stderr 或集群主机文件。若设置了 `minClearBytes` 且过期组总字节数低于该阈值，则不清理任何组。超过 `maxFileBytes`（默认 16 MiB）的单文件或 0 字节 spill 文件被拒绝并删除，不作指针广告。`save` 只在清理后文件仍存在于磁盘时返回绝对路径；任何文件系统失败都清理部分产物并返回 `undefined`，调用方据此省略指针，绝不给出悬空路径。`dispose` 注销 exit 钩子并删除所有登记文件（仅当目录由本 store 创建时才删除目录）。
- **`dsh-ssh` agent 工具与流式 exec。** `ssh_exec` 和 `ssh_cluster`（`packages/dsh-ssh/src/tools.ts`）接受可选 `{ maxInlineBytes, overflowStore }`（组合根 `src/index.ts` 传入同一个 `OverflowStore` 并在 `ctx.effect` 中销毁）。内联流用 `tailBoundUtf8` 截断（`maxInlineBytes` 内尾保留，默认 `SSH_EXEC_INLINE_MAX_BYTES = 64 * 1024`，UTF-8 边界安全，切口落在多字节字符中间时去掉开头替换符）。当任一流超过内联预算或引擎返回 `result.truncated === true` 时，工具用 `exec.callId` 调 `store.save(toolCallIdOf(exec), ...)` 把完整捕获的 stdout 与 stderr 段落写入一个 overflow 文件，并返回 `truncated: true` 与可选 `overflowPath`（作为可选字段声明在 `output.schema` 中，使 canonical `value` 也有界）。`renderExec` 输出 `[output truncated; full captured output saved on the DSH host: <path>]`（保存失败则为 `overflow file unavailable`），`renderCluster` 在保留状态前缀的前提下追加各主机指针；一次 `ssh_cluster` 的所有主机文件共享同一个 `toolCallId`。`ExecResult.truncated`（`protocol.ts`）仅在 2 MiB 引擎捕获上限真的丢掉字节时由 `execCommand` 写入，`ClusterResult.truncated` 在 `cluster.ts` 透传，未截断结果的既有形状逐字节不变。跨插件 `dshSsh.exec` 与 `engine.exec` 保持引擎级捕获语义不变；`remote-projects` 内部读取不截断也不落 spill。
- `execStreamCommand`（`src/engine/stream-exec.ts`）接受可选 `overflow?: { store: OverflowStore; toolCallId?: string }`。内存 `stdout`/`stderr` 缓冲保持既有 `maxStdoutBytes` / `maxStderrBytes` 行为供内部调用方使用，而当某流超过内存上限时，store 的 `openSpill` 先写入全部已缓冲块加上当前完整块，再写后续每个完整块到 spill fd，在 `buildResult` 中关闭并 `commit` 到 `StreamExecResult` 的 `stdoutOverflowPath` / `stderrOverflowPath`。spill 写失败会丢弃该文件、置失败锁存标志避免逐块重试风暴，且绝不在 ssh2 `data` 监听器内抛异常。不传 `overflow` 的调用方不写任何文件。
- **`dsh-browser-view` 长输出与预算裁剪。** `evaluatePage`（`src/core/evaluate.ts`）保留按字符计的 `max_chars` 切片并接受可选 `options.onOverflow(fullText)`；发生截断时仅当 `onOverflow` 返回路径才返回 `overflowPath`。`BrowserViewService.evaluate` 把 `onOverflow` 接到本服务 `OverflowStore`（带 `toolCallId` 与 `labelPrefix: 'dsh-browser-view'`）。`fitSnapshotToBudget`（`src/core/snapshot.ts`）按深度优先顺序取 `snapshot.nodes` 的最长前缀，使逐节点 `JSON.stringify(node).length + 2` 之和不超过 `maxChars`（默认 `SNAPSHOT_OUTPUT_CHAR_BUDGET = 120_000`），相应设置 `truncated`，保留原始 `ref` 编号，并在裁掉节点或因保留 `delta` 超预算时省略 `delta`。`BrowserViewService.snapshot` 在预算裁剪前先经 `tabs.recordSnapshot` 登记完整 ref，先应用 `query` 过滤，仅当 `fitSnapshotToBudget` 裁掉节点或丢弃 `delta` 时把完整 JSON 观察写入 overflow 并返回 `overflowPath`。保留的内联 ref 仍可对照完整登记观察解析。`tools.ts` 在 `SNAPSHOT_OUTPUT_FIELDS` 与 `browser_evaluate` 输出 schema 中声明可选 `overflowPath` 并透传 `exec.callId`。
- **`coalesceLatest` 与每 sink 帧背压。** `packages/dsh-browser-view/src/core/coalesce.ts` 导出纯函数 `coalesceLatest<T>(deliver, schedule = queueMicrotask)`：最多一个在途 `deliver` promise、最多一个待投项（`push` 覆盖待投槽），严格串行投递，`deliver` 抛错被容纳以便后续快照继续流动，并通过 `flush()` / `dispose()` / `pending` / `hasQueued` 提供确定性生命周期控制。`BrowserViewService`（`src/host/service.ts`）只把 `kind: 'frame'` 广播事件路由进每 sink 的 `LatestCoalescer`（`attach` 退订、异常移除、`dispose` 都走 `removeSink` 销毁对应 coalescer）；`hello`、`state`、`action`、`error` 事件仍同步按序投递。当 `sink.bufferedAmount`（由 `routes.ts` 的 `socketSink` 暴露）不高于 `FRAME_BACKPRESSURE_HIGH_WATER`（默认 512 KiB）时，`deliverFrame` 同步发送；否则 `deliverAfterDrain` 等待 `waitForFrameCapacity`（`BrowserViewServiceOptions` 可注入，默认为最多 200 轮 `setImmediate` 等待至低于高水位一半），若结束后 socket 仍高于高水位或 `coalescer.hasQueued` 已有更新帧则丢弃本帧，否则发送一次。

## Testing

`packages/dsh-ssh/tests/output-overflow.spec.ts` 覆盖整组 `toolCallId` 清理、新近度刷新、`minClearBytes` 边界算术、POSIX 上的 `0600`/`0700` 权限位、所有平台的文件内容与 `dispose` 私有目录移除、真实磁盘文件上的固定种子 `shared/testing/pbt.ts` 模型对照属性、`ssh_exec` 尾保留截断/完整文件回读/schema/render 检查、阈值内原样透传、写盘失败省略 `overflowPath`、`exec.callId` 端到端清理、共享 `ssh_cluster` 分组，以及基于假池化客户端的 `execStreamCommand` 完整流 spill 与默认不落盘分支。

`packages/dsh-browser-view/tests/core/coalesce.spec.ts` 与 `packages/dsh-browser-view/tests/host/output-and-coalesce.spec.ts` 覆盖在途投递期间的单待投槽合并、同 tick 突发合并、`dispose` 取消、抛错容纳、带严格在途上限与有序子序列断言的随机种子异步突发循环、`browser_evaluate` 与 `browser_snapshot` overflow 指针与 schema 校验、截断后内联 ref 可点击、服务内 `toolCallId` 清理、`fitSnapshotToBudget` 原样保留、按 sink 帧突发合并、拥塞 socket 只投最新帧，以及 `socketSink.bufferedAmount`。

## Alternatives considered

把单个 `OverflowStore` 放进 `shared/` 并加入 `scripts/sync-shared.mjs` 被否决：`scripts/sync-shared.test.mjs` 硬编码了消费副本计数且并行 PR 改清单会互相冲突，跨包相对 `src/` 导入也会触发 `tsconfig.build.json` `rootDir: "src"` 声明构建失败。放在 `src/engine` 和 `src/host` 的包内副本符合[远端同步对账账本](../architecture/2026-12-26-remote-sync-reconciliation-ledger.md)记录的先例。

全局调小 `execCommand` / `execStream` 引擎缓冲或让所有引擎流无条件落盘被否决：`remote-projects/manager.ts` 通过 `execStream` 读取 JSON/会话数据，跨插件 `dshSsh` 服务承诺返回引擎捕获范围内的原文，而后台探测绝不能产生磁盘文件。在 `tools.ts` 约束 agent 工具 `value`/`content` 并在 `execStream` 提供可选 spill，把上下文卫生与引擎消费方隔离。

合并 `dsh-ssh` 远程项目 `{ type: 'delta' }` 帧或把异步快照泵与同步 delta 发送混用被否决：delta `items` 是增量，丢掉中间 delta 会永久丢条目，把快照排到更新的 delta 之后还会弄乱游标。浏览器投屏 `frame` 事件是自包含完整图像，按 sink 串行 `coalesceLatest` 只丢已被超越的帧，不重排也不丢状态更新。

为跨宿主重启持久化而把 overflow 文件放到 `$DSH_HOME` 或工作区被否决：工具输出可重跑命令恢复，而持久保存远端命令输出和页面文本会扩大隐私面；私有 `0700` 临时存储、`toolCallId` LRU 保留 3 组、`dispose` 与进程退出清理把留存期收得很紧。这也是 `dsh-browser-view` AGENTS 中禁止持久化页面文本规则被狭义修订为仅允许短暂临时 overflow、同时截图仍严格只走宿主附件服务的原因。

只在 overflow 文件里存被裁掉的切片而非完整流被否决：overflow 文件保存完整捕获流（首次 spill 时写已缓冲前缀加后续完整块）与 DSH 自带 `dsh-subprocess-local` 的 `spillPath` 约定（`[output truncated; full output: <path>]`）一致，模型可用普通本地文件工具读取上下文。

## Consequences

- 超长 `ssh_exec` 和 `ssh_cluster` 工具输出在每个流的 canonical `value` 与渲染 `content` 中最多放入 `maxInlineBytes`（默认 64 KiB），附带宿主本机指针 `overflowPath`，模型可用本地文件工具读取。超出最新 3 个 `toolCallId` 分组的旧 overflow 文件可能在会话仍在运行时就被删除，因此模型应尽快读取 `overflowPath` 而非假定它永久存在；写盘失败时不返回悬空指针，被清理后的恢复路径是用更窄的过滤条件重跑命令。
- overflow 文件不做脱敏或密钥扫描，与文档已声明的 `dsh-ssh` 非脱敏安全模型一致；其保护来自文件系统权限（`0700`/`0600`）与短生命周期，而不是遮罩。`dsh-browser-view` 截图完全不受影响，仍只经 `ctx.attachments.saveImage`。
- 拥塞的浏览器面板收到的中间帧更少，容量恢复后只收到最新帧，而非帧事件与未拥塞面板仍即时投递。`browser_snapshot` 超预算落盘时内联 `since_revision` 的 `delta` 会被省略，因此传了 `since_revision` 且看到 `overflowPath` 的调用方应读取 `nodes` 或 `overflowPath` 而不是依赖 `delta`。
- 未截断的既有工具结果、未传 `overflow` 的 `execStream` 调用方与 `dshSsh` 服务消费方看到的结果形状不变。作为同进程宿主包，重建后的包需要重启 DSH 服务后生效（需要用户重启 DSH 服务后生效）。
