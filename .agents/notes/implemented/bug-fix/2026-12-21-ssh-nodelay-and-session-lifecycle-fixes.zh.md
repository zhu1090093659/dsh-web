# Agent Note: SSH TCP_NODELAY 与引用计数会话读取取消

Status: implemented

## Problem

`dsh-ssh` 中所有 SSH 传输连接（经 `connectChain` 与 `connectClient` 建立的池化 exec、跳板各跳与独立 PTY shell）都沿用 ssh2 默认 socket 设置，而 ssh2 从不调用 `setNoDelay`。OpenSSH `sshd` 服务端自身已开启 `TCP_NODELAY`，因此客户端小包请求-响应往返在客户端一侧多付一次 40 ms 延迟 ACK 停顿：回环持久 `openExecChannel` 往返实测中位 41.156 ms，`SshEngine.execStream` 短命令实测中位 123.31 ms。

同时 `RemoteProjectsManager.readSession` 把参数相同的并发读取合并为同一个共享 `task`，仅用 `raceAbort` 把各调用方的 `AbortSignal` 竞速到外层包装 Promise 上，底层 worker 或 `execStream` 传输根本收不到信号，取消读取后远端任务与重试仍跑到结束。但若把某一个调用方的 signal 直接塞进共享任务又会引入相反缺陷：一个调用方取消会把共享该读取的所有其他调用方一并中断。

右侧栏 Git diff 行 span 使用 `css['diff_' + kind]` 渲染。早先一次静态未使用 CSS 清理因字符串拼接避开了纯文本类名扫描而删掉五条 `.diff_*` 规则，导致 diff 行类名为 undefined、颜色高亮丢失。

## Decision

`packages/dsh-ssh/src/engine/connection-pool.ts` 的 `connectClient` 在 `client.connect(config)` 之后立即同步调用 `client.setNoDelay(true)`，并以 `typeof client.setNoDelay === 'function'` 守卫。ssh2 在 `connect()` 内同步创建 `this._sock`（`client.js:290`），因此放在 `connect` 之后生效、放在之前则是静默空操作；该守卫同时兼容非 TCP 的自定义 `sock` 流与省略该方法的测试 `Client` 替身。由于 `connection-pool.ts` 是 `src` 中唯一的 `new Client()` 调用点，池化、跳板与 PTY shell 连接全部获得该设置。

`readSession` 保留按读取参数键控的单飞 `inFlightSession` 去重。每个共享 `InFlightSessionEntry` 持有内部 `AbortController`、`consumers` 引用计数和随 `task` 结算更新的 `settled` 标志。`consumeSessionTask` 在挂接时递增 `consumers`，每个调用方在结算或自身取消时只释放一次；只有 `consumers` 在未结算时降到 0（或 `invalidateAlias`/`dispose` 显式中止该条目）才触发内部 controller，向 `worker.requestEnvelope` 与 `engine.execStream` 同步传递取消。尚有其他消费者挂接时的单个取消只以 `operation aborted` 拒绝该调用方，共享传输继续运行。`entry.task` 挂接的处理函数总是正常 resolve，所有消费者离开后迟到的拒绝不会成为未处理拒绝；`inFlightSession` 清理仅在 Map 仍指向同一条目时删除。`executeSessionRead` 原有的 worker/execStream 错误分支在 `options.signal?.aborted` 为真时本就不做回退重试。

unchanged 的 `readSession` 页以 `previousRunning`（由 watch 循环传入）为底、LRU/false 为回落并在桥不可用时先 best-effort 刷新 detached 存活缓存再经 `reconcilePageRunning` 调和，事实记录见[远程会话运行状态](2026-12-19-ssh-remote-orphaned-turn-liveness.zh.md)；worker 行缓冲事实见[常驻远端 worker](../architecture/2026-12-18-ssh-persistent-remote-worker.zh.md)；共享 SSH 启动输入门禁事实见[CLI Harness 子插件](../architecture/2026-12-19-agents-cli-harness-subplugins.zh.md)。

`remote-projects.module.css` 恢复五条 `.diff_add` / `.diff_del` / `.diff_hunk` / `.diff_meta` / `.diff_ctx` 规则，动态键约束写入 `packages/dsh-ssh/AGENTS.md`。

## Testing

`tests/transport-lifecycle-pbt.spec.ts` 覆盖混合 raw/gzip worker 帧乱序与随机字节切分（含多字节 UTF-8 与 2 MiB 负载）、含待处理换行的精确 64 MiB 字符上限与上限加 1 边界、对内嵌 SSH 服务端 `TCP_NODELAY` socket 应用与真实命令执行、worker 与 `execStream` 两条路径在单人/共享一人离开/全离开/别名失效模式下的引用计数取消、以及清空 LRU 后 unchanged 页上的随机 watch 轮询。`tests/harness-session-transport-pbt.spec.ts` 运行 240 组随机 `openSsh` env 键与 argv 用例（含真实 `/bin/sh` 值往返与 mkdir 前拒绝断言）。`tests/remote-projects-ui.spec.tsx` 断言 Git diff 行 span 带有互不相同且非空的 CSS Modules 类名。`worker.frame.large` 同机交错基准结果记录在 `benchmarks/ssh/README.md`（8 MiB 帧端到端含解析中位加速 41.9x）。

## Alternatives considered

把 `client.setNoDelay(true)` 放在 `client.connect(config)` 之前被否决：ssh2 在 `connect()` 内才给 `_sock` 赋值，`setNoDelay` 看到 `undefined` 静默不生效（在未开 NoDelay 的测试服务端上实测 82.152 ms 对默认 82.166 ms 无差异）。

把各调用方 `AbortSignal` 直接传入去重后的 `executeSessionRead` 任务被否决：`inFlightSession` 下两个并发调用方共享一次底层传输，一方取消会杀掉全部共享者的读取。引用计数内部取消既保留去重又只回收无人等待的传输工作。

单个请求取消就关闭 `RemoteProbeWorker` 通道被否决：该通道被最多 64 个并发请求共享，关通道会误拒无关健康请求；远端 worker 取消消息留给协议层改动另行处理。

验证过程中曾尝试在 `pollWatch` 中屏蔽所有 `unchanged` 时的 `running` 变化，随后被回退：宿主桥死亡但日志无新增时孤儿回合无法收敛（`0ad28c35b` 回归测试超时）。改为从 `previousRunning` 调和再叠加存活探测后两个保证同时成立。

只恢复 `.diff_*` 规则而不加回归测试或动态键纪律被否决：这组规则已被静态未使用 CSS 扫描删过一次，因此 UI 测试钉住非空且互异的 span 类名，AGENTS 钉住拼接键规则。

## Consequences

本机对真实 OpenSSH `sshd` 的回环持久通道往返中位从 41.156 ms 降到 0.048 ms（857.4x），`execStream` 短命令中位从 123.31 ms 降到 4.24 ms（29.1x）；若服务端自身也未开 NoDelay，仅客户端开启仍可消掉两个 40 ms 停顿中的一个。TCP_NODELAY 只改变分包聚合时延，不改变字节序或 SSH 语义，远端主机无需任何改动。取消最后一个等待者现在会真正中止底层远端读取传输而不是让它无人消费地跑完，宿主销毁与别名失效也会中止在途读取。改动按根目录运行期规则随构建与宿主重启加载；客户端 bundle 重编后页面刷新即可加载样式。
