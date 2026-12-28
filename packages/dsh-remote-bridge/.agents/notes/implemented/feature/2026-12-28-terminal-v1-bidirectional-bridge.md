# 双向终端桥接 `terminal.v1` 决策与契约记录

日期：2026-12-28
范围：`packages/dsh-remote-bridge` 独占（建立在 bridge-core 的 minor 23 之上；不提交、不推送；不触碰 `node-pty`，宿主为事实源）。

## 1. 协议面与门控

- `PROTO = 1` 不变，`MINOR = 23` 保持不变（bridge-core 已将 22 -> 23，本次在 minor 23 内追加 `terminal.v1`）。
- 新增能力 `CAP_TERMINAL = 'terminal.v1'`：追加进 `SERVED_CAPABILITIES`（共 40 个内置能力）；9 个方法 `terminal.list/shells/create/attach/input/detach/close/rename/handBack` 进入 `KNOWN_METHODS`（73 -> 82）并全部在 `METHOD_CAPABILITY` 映射到 `CAP_TERMINAL`（29 -> 38）。未声明 `terminal.v1` 的客户端在读取任何宿主状态前回 `unknown-method`；未配对连接回 `unpaired`。
- 新主题 `TOPIC_TERMINAL_FRAME = 'terminal.frame'`：由 `BridgeConnection` 内部 `#emit` 只发给拥有该附件的本连接，绝不走 `BridgeHub.broadcast`。

## 2. 精确 WIRE_TABLE（已对真实 `TYPERT.invocations` 核验）

对照 DSH `0.4.0-rc.1` 的 `@deepseek-ai/dsh-api-terminal-controller` 生成文件 `lib/typert.host.js`：

- `terminal/list`：`{ names: ['sessionId'] }`（无 `agent` lookup，直接收 `sessionId`，不激活 Agent，离线/伪 session 亦可查询）。
- `terminal/shells`：`{ names: ['agentId'] }`；`terminal/environment`：`{ names: ['agentId'] }`（桥内部每次 attach 读取限额用，不单独暴露第 10 个客户端方法）。
- `terminal/create`：`{ names: ['agentId', 'request'] }`，`request = { id, cols, rows, shellPath? }`。
- `terminal/attach`：`{ names: ['agentId', 'id'] }`（`mode: 'stream'`，有 uplink schema）。
- `terminal/close`：`{ names: ['agentId', 'id'] }`。
- `terminal/rename`：`{ names: ['agentId', 'id', 'title'] }`。
- `terminal/handBack`：`{ names: ['agentId', 'id', 'confirmed'] }`。
- `terminal.input` 与 `terminal.detach` 不对应独立 unary Remote 端点：`input` 喂给当前 `terminal/attach` 流的 `uplink`，`detach` 取消该流。
- `src/core/wire.ts` 的 `GatewayInvokeRequest` 增补可选 `uplink?: AsyncIterable<unknown>` 与 `uplinkWindow?: { maxBytes, frameOverheadBytes }`（与 `@deepseek-ai/dsh-api-gateway` 的 `InvokeRemoteRequest` 结构兼容），`BridgeGateway.stream` 因此可直接承载 duplex 调用。所有调用继续使用桥自己的 `ownerPeer`（`{kind:'owner'}`），客户端 payload 里的 `peer` 字段被忽略。

## 3. 真实 Remote 语义依据（读自 `terminal-controller/src/index.ts` 与 `terminal.ts`）

- 宿主 `TerminalController.attach` 返回 `RemoteStream<TerminalFrame, TerminalInput>`，从 `this.ctx.invocation.uplink()` 读输入、`invocation.uplinkWindow` 写进 `snapshot.inputWindow`；取消 `signal` 时进程保留（注释明确 `attachment cancellation; the process remains alive and input is never replayed`），`finally` 移除 follower、释放 controller 并 `await uplink.return?.()`。
- 宿主 `BrowserTerminal.consumeInput` 严格校验 `command.sequence === ++sequence`（每个附件从 1 连续递增），跳号直接抛错终结附件流；且输入超 `maxInputBytes`、resize 尺寸超 `maxCols`/`maxRows` 时若非 `terminal/control-unavailable` 也会 `follower.fail(error)` 终结整个附件流。因此桥侧：
  1. 每个附件由桥重新分配连续 `hostSequence`（从 1 起），拒绝的入队（缓冲溢出）同步回滚 `hostSequence` 保证已入队项绝无跳号。
  2. 客户端可选 `sequence` 作为幂等键去重（`<= lastClientSequence` 回 `{ok:true, duplicate:true, sequence}`，绝不二次写入 shell），并在宿主 `ack` 帧上附带映射出的 `clientSequence`（映射表上限 4096、随 ack 删除）。
  3. attach 前读取 `terminal/environment`（失败回退默认 64 KiB / 500x200），入队前按 UTF-8 字节数校验 `maxInputBytes`、按 `2..maxCols` / `1..maxRows` 校验尺寸，非法输入回 `invalid-args` 而不进宿主流。

## 4. 背压、限流、顺序与清理

- `TerminalUplinkQueue`：容量 256 KiB（对齐网关默认 `streamInboxBytes = 262144`），按 `JSON.stringify(item)` 的 UTF-8 字节数精确计量；`uplinkWindow` 传 `{ maxBytes: 262144, frameOverheadBytes: 64 }` 使宿主 `snapshot.inputWindow` 如实公告给手机。队列满回 `terminal-input-overflow`（不静默丢弃、不关闭附件流），宿主通过 `UplinkDecoder` 拉取形成天然背压；队列 `close()`/`return()` 丢弃全部未读项，绝不重放。
- 并发 WebSocket 到达顺序：`websocket.ts` 对每条消息 `void connection.handleText(text)`（并发进入 dispatch）。`terminal.input` 的校验、令牌桶扣减、序列分配与入队之间没有任何 `await`，在同一单线程 JS 栈内同步完成，因此同连接输入严格按到达顺序入队。
- 每连接限流：双令牌桶（命令 120 突发 / 每秒 60；字节 256 KiB 突发 / 每秒 128 KiB），超限回 `rate-limited` 且不入队；每连接最多 16 个活动附件（超限回 `terminal-attachment-limit`）。
- 下行无桥侧额外排队：pump 直接消费 `gateway.stream` 的 `AsyncIterable` 并经 owning connection `#emit` 写出（宿主自身 `TerminalFollower` 有 `maxBufferedBytes` 2 MiB 上限保护）。每次 `await iterator.next()` 之后都检查 `!attachment.stopped && !signal.aborted && !this.#disposed`，杜绝被替换/已释放附件的迟到帧漏发。
- 生命周期与清理：`BridgeConnection.dispose()` 调用 `TerminalService.dispose()` 同步 abort 全部附件 controller 并关闭 uplink；同连接重复 `attach` 同一 `id` 先退役旧附件再建新流；`gateway.stream` 尚未 resolve 就被 detach/替换时在 resolve 后立刻 `return()` 关闭新流。附件自然结束或出错时向本连接发一帧 `{type:'end', reason:'ended'|'error', ...}`。

## 5. detach/close 边界与保密

- `terminal.detach`（幂等，重复 detach 回 `{ok:true, detached:false}`）、socket 断连（`dispose`）、同 id 重 attach 都只取消流，绝不调用 `terminal/close`，宿主 shell 继续存活；重连/重 attach 由宿主新 `snapshot` 恢复完整当前屏幕（含离线期间输出），输入序列号重新从 1 开始。
- 只有 `terminal.close` 调宿主 `terminal/close`（宿主侧幂等杀进程范围、重复 close 成功），成功后才清理本地附件；写方法全部单次 `invoke` 不盲重试。`terminal.create` 除宿主按 `id` 幂等外，桥内用 `#pendingCreates` 合并同 `(agentId, id)` 的并发调用。
- 敏感输入（`data`）与屏幕内容（`screen`、输出 `data`）绝不写日志：输入错误消息只含字节/尺寸上限数字不含原文；网关/流错误日志只记 `${namespace}/${method}` 与稳定错误码（及宿主固定英文错误摘要，不含用户输入）。

## 6. 测试与验证证据

- `tests/terminal.spec.ts`（22 项）：协议/能力/unpaired 门控、WIRE_TABLE 精确映射、unary 透传与 owner peer、create 并发合并与单次不重试、duplex snapshot/output/ack/clientSequence、重复序列幂等吸收、跨连接只发 owning connection（多连接 Hub 实测）、256 KiB 背压溢出后恢复与无跳号、UTF-8 多字节与 environment 尺寸边界、每连接限流与时间 refill 隔离、附件数上限、幂等 detach 与未读丢弃、scope 不符 detach 保护、close 杀进程幂等、socket 断连不杀进程、同连接重 attach 替换与迟到旧帧抑制、跨连接 socket 重连快照与新序列空间、伪 session list 与伪 session attach 失败清理后恢复、宿主流自然结束 end 帧、敏感输入不写日志。
- 另用一次性临时测试（运行后已删除，不入库）以真实 `@deepseek-ai/dsh-api-gateway` 的 `TypertGatewayService.prototype.stream/invoke` + `terminal-controller/lib/typert.host.js` 的 10 个严格 `TYPERT` 描述符 + 真实 `UplinkDecoder` 驱动 `TerminalService`，验证 `assertExactArguments`、lookup `wireTypeSymbol`、严格 zod uplink 编解码、`uplinkWindow` 传递、ack 与 abort 清理全部通过。
