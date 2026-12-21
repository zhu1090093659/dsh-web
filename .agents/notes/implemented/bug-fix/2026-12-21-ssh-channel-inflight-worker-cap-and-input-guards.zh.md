# Agent Note: SSH openChannel 在途槽位守恒、Worker 并发上限与输入门禁

Status: implemented

## Problem

多处引擎层资源与输入校验不变量对抗恶意时序或输入时失守。第一，`openExecChannelCommand` 传给 `withClient` 的回调 Promise 只在流 `close`/`error` 或 `client.exec` 出错时 resolve：15 秒打开超时或 signal abort 只拒绝外层 Promise 或清理流，不 resolve 内层 Promise，导致 `withClient` 的 `finally` 永不递减 `record.inFlight`。远端静默时 `inFlight` 永久为 1，把池化 TCP 连接钉死不被空闲回收（abort 时 `channel.closed` 也恒为 false）。第二，`RemoteProbeWorker.requestEnvelope` 只在 `await this.ensureChannel()` 之前检查 `pending.size >= 64`，冷启动并发请求在 await 前全部通过检查、await 后全部写入（实测 200 个并发全部越过 64 上限）。第三，`ExecChannel` 的 `on*` 订阅没有解绑 disposer，且 `dsh-task-board-ssh` 的 `contract.ts` 漏了 `openChannel` 与 `DshSshChannel`。第四，几处输入校验收紧不足：`parseJumpSpec` 用 `Number()` 接受 `2e1`/`0x16`，`privateKeyError` 缺 `^` 起始锚定且未先 trim，`validateHostPayload` 允许 `-` 开头的主机名进入 `proxyCommand` `%h` 展开变成选项注入。另外评审发现 `settleInner` 初版用 `settledInner` 标志会在 `innerResolve` 赋值前被超时提前置位，导致迟到回调分支空转再次泄漏 `inFlight`（已一并修复）。

## Decision

`openExecChannelCommand` 中的 `settleInner()` 直接调用并清空 `innerResolve`（不设独立锁死标志，依赖原生 Promise `resolve()` 幂等），`fn` 执行器开头若发现 `closed` 或 signal 已 abort 则直接调用 `resolve()`（覆盖 `openTimeout` 在 `withClient` 等待 `acquire` 期间触发的场景）。流 `close`/`error`、`exec` 出错、`openTimeout`、`onAbort` 与 `runner.catch` 全部调用 `settleInner()`。打开后 abort 本地执行 `finish(null)` 使 `closed=true` 并只通知一次 close 监听（不触发 error 监听），best-effort 清理本地流，绝不对共享池连接调 `client.end()`。四个 `on*` 返回幂等解绑函数，返回类型在 `ExecChannel`、`service.ts` 的 `DshSshChannel` 与 `dsh-task-board-ssh` 的 `contract.ts` 统一为 `void | (() => void)`；`contract.ts` 同时补齐 `DshSshChannel` 与可选 `openChannel?`，使缺 `openChannel` 的旧版 `dshSsh` 服务仍能注入。

`requestEnvelope` 保留 await 前快速预检，并在 `await this.ensureChannel()` 之后分配 `nextId` 与 `pending.set` 的同一同步代码段内复查 `disposed` 和 `pending.size >= 64`，超限以不变文案 `too many pending remote worker requests` 拒绝。`parseJumpSpec` 非空端口字符串先过 `/^\d+$/` 再转 `1..65535` 数字。`privateKeyError` 先 trim 再用 `/^-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/` 匹配。`validateHostPayload` 与 `HostStore.update` 拒绝 `host.trim().startsWith('-')`（报 `host must not start with -`）。

## Testing

`tests/channel-pool-guards-pbt.spec.ts` 覆盖 abort 与打开超时下的池 `inFlight` 守恒（含 `acquire` 未完成时触发超时的迟到 record `inFlight` 归零回归用例）、幂等 listener 解绑、冷启动 200 并发恰好 64 放行（`pending` 最终回 0）、跳板端口词法 PBT、私钥头锚定 PBT 与 host 前导 `-` 在 create/update 的拒绝。`dsh-task-board-ssh` 的 `tests/contract-surface-pbt.spec.ts` 用编译期 `Equals` 断言加 TypeScript AST printer 归一化（经 `node:fs` 读文本，不跨包 import `src`）核对 `service.ts` 与 `contract.ts` 的 `DshSshChannel` 和 `DshSshService` 类型结构一致并有变异敏感性。`connection-pool`、`invariants-concurrency`、`invariants-stream`、`engine`、`store`、`service` 既有测试与 `dsh-ssh`、`dsh-task-board-ssh` 全量测试均通过。

## Alternatives considered

超时或 abort 时直接 `client.end()` 被否决：池化 Client 被并发 exec 与通道共享，关底层 socket 会误杀同连接上无关在途请求。

把 `on*` 返回类型改成严格 `() => void` 被否决：测试里返回 `void` 的 fake channel 实现不能赋值给「返回函数的函数」。`void | (() => void)` 保持兼容。

同时拒绝 `-` 开头的 `user` 被推迟：既有基线 PBT 生成器（`host-validation-pbt.spec.ts`）显式生成 `-` 开头用户名并断言合法。本次对 `host` 无条件拒绝前导 `-`。

把 `contract.ts` 的 `openChannel` 设为必填被否决：以保持对未提供 `openChannel` 的旧版 `dsh-ssh` 服务和既有测试字面量的类型兼容。

## Consequences

`openChannel` 超时和取消现在能立即释放连接池在途槽位而不影响同一共享连接上的其它请求；需要解绑订阅的调用方可在 `typeof off === 'function'` 时调用返回的 disposer。`dsh-task-board-ssh` 等 `dshSsh` 消费方获得同形的 `openChannel`（可选增量以保持兼容）与 `DshSshChannel` 类型。带垃圾前缀行的内联私钥、科学计数/十六进制跳板端口、`-` 开头主机名（含 PATCH 更新）会被明确拒绝。Worker 冷启动并发突发不会超过 64 个在途请求。改动在宿主 bundle 中，需用户重启 DSH 服务后生效，远端无需升级。Worker 相关不变量见 [ssh-persistent-remote-worker](../architecture/2026-12-18-ssh-persistent-remote-worker.zh.md)。
