# Agent Note: 远程回合生命周期与传输和插件生命周期解耦

Status: implemented

## Problem

在未运行宿主回合桥的 SSH 主机上，`dsh-ssh` 此前把每个远程回合作为直接挂在 SSH stdio 通道上的前台 `dsh --profile sdk-preset` 进程运行。三重生命周期耦合反复把健康的长回合中途杀掉，留下未闭合的会话回合、死亡的子代理与丢失的后台任务注册表：

1. 浏览器 WebSocket 路由把每个 `turn_started` 记入 `ownedRuns`，并在 `ws 'close' / 'error'` 时调用 `manager.cancelTurn(runId)`。任何浏览器刷新、关标签页或连接抖动都会中止 SSH 流。
2. `dsh-ssh` 路由 effect 的清理函数调用 `remoteProjects.stopAllStreams()` 和 `closeProjectsStream()`。官方 `dsh-hmr` 监听 profile `cordis.patch.yml`，并按 inode/大小/mtime 比对链接包根目录下的已加载模块；外部配置重写（例如 Magpie 写路由）叠加并发 `pnpm build` 重写产物，即使源码没变也会销毁并重启 `dsh-ssh` fiber，杀掉全部在途回退回合。本机 `dsh web` 服务重启产生同样后果。
3. 回退启动器捕获 `SIGINT/SIGTERM/SIGHUP` 与 stdout 错误后对运行时进程组发 `SIGKILL`。被杀的回合写不出 `turn/end`；修复逻辑只在下次 `session/resume` 时补写关闭事件（时间戳复用最后一条真实事件），内存中的子代理随之死亡，下一轮看到空的 `job_list`，即使实际渲染进程仍在运行。

此外，模型请求在响应头返回前挂起时会撞上 undici 的 300 秒 `headersTimeout`，而 provider 的 `streamIdleTimeoutMs` 大于 300 秒、DSH 又对 `TIMEOUT` 最多重试 5 次，形成 25-30 分钟只刷重试行的静默黑洞，看起来就像会话断了。

## Decision

非桥 `sdk-preset` 回合在远端以独立会话（detached）方式执行，本地 SSH 上连接的只是一次性跟随器。本决策不改变宿主桥回合（只要 `hostTurnAvailable` 且预设支持就优先使用），并保留 [远程预设回合回退](2026-12-19-remote-preset-turn-fallback.zh.md) 中的 `sdk-preset` JSON-RPC 协议、预设挂载、模型解析与补丁生成逻辑。

- `buildRemoteTurnCommand` 在 SSH 上运行一个引导/跟随脚本。它在远端创建 `$DSH_HOME/dsh-ssh-turns/<runId>/`（0700，文件 0600），写入 `input.json` 与 `runner.js`（原有的 SDK JSON-RPC 启动器源码不变），以 `detached: true` 和文件 stdio 启动运行器（stdin 读 `input.json`，stdout 写 `events.jsonl`，stderr 写 `stderr.log`），原子写入 `status.json`（临时文件加 rename），随后只把 `events.jsonl` 的完整行尾随到 stdout，每 15 秒输出一行本地 `heartbeat` 以重置管理器的流空闲计时器。运行器退出后跟随器排空文件、记录 `done: true`、`exitCode` 与 `finishedAt`，并以运行器的退出码自然退出。
- 由于运行器的 stdin/stdout/stderr 都是普通文件且自成一个会话与进程组组长，跟随器死亡、SSH 通道拆除、本地插件 HMR 销毁（`stopAllStreams`）和本机 `dsh web` 重启都不会向运行器或其运行时进程组发任何信号。非 `cancelRequested` 的本地中止在返回时不发送 `turn_done`，客户端不会对仍在运行的远端回合收到虚假的 `cancelled: true`。
- `routes.ts` 中浏览器 WebSocket 的 `close`/`error` 现在只停止该连接拥有的 watch，绝不调用 `cancelTurn`。取消只能来自用户显式操作：`cancel` 帧对任意匹配的本地活跃回合调用 `cancelTurn(runId)`（不再限定当前 socket 的 `ownedRuns`）；`cancel-session` 先执行 `cancelDetachedSession`，再尝试宿主桥 `cancelRemoteSession`（两者都没停到任何回合时仍保留原有的宿主未运行报错）。显式回退取消在远端调用 `buildRemoteTurnCancelCommand`，向匹配（按 `runId` 或 `sessionId`，且 `done !== true`、pid 存活）的运行器 pid 发 `SIGTERM`，1.2 秒后仍未退出则补 `SIGKILL`；启动器自身的 SIGTERM 处理函数负责终止其运行时子进程组。所有标识符都封装在 base64 编码的脚本内部，不进入 shell 参数。
- `buildActiveRemoteTurnsCommand` 扫描 `$DSH_HOME/dsh-ssh-turns/*`，清理完成超过 30 分钟或目录超过 24 小时的残留，把 pid 已死但未标完成的条目补标完成，并返回带有非空 `sessionId` 的存活运行。`RemoteProjectsManager` 按别名缓存这些会话 id 共 5 秒，并在 `resolveSessionRunning` 中计入，使本机重启或插件热重载后仍能通过耐久会话 watch 准确报告和推送运行中的会话。

客户端 `RemoteProjectsController` 把传输层错误与回合错误分开记录：会话运行中发生流断开时保持 `running: true`，在随后健康的 `snapshot`、`delta` 或非错误 `status` 帧到达时清除传输错误，同时让发送失败/回合失败横幅继续跨过后台快照保留。对于在响应头前挂起的宿主模型 provider，仍需在宿主 profile 设置里配置 provider 级边界（例如低于 undici 300 秒 `headersTimeout` 的 `streamIdleTimeoutMs` 和有上限的 `retryPolicy.maxRetries`）；那属于宿主配置，不写死为插件策略。

## Alternatives considered

让启动器继续挂在 SSH stdio 上，只调大 `turnIdleTimeoutMs` 或增加心跳：否决，它在本机 `dsh-web` 重启、插件 HMR 销毁和连接池断开时依然会杀掉所有在途回合，也无法在本机进程退出后继续存活。

要求每台远端机器常驻一个完整的 `dsh web` 守护进程以始终提供宿主桥：作为前置条件否决，因为它给那些刻意不运行主 DSH 宿主的机器强加监听端口、启动令牌管理与长期服务。按回合独立的 detached 运行器不需要预装守护进程或监听端口，并在完成后自行回收运行时。用户本身已运行带本插件的远端宿主时，宿主桥仍是首选。

在 WebSocket 关闭时继续杀掉回合以保持「视图拥有回合」语义：否决，远端工作（视频渲染、多代理验收、长工具调用）属于会话而非某个浏览器标签页的 socket；用户预期关页面或刷新后重连回正在运行的任务，这也与宿主桥行为一致。

在宿主桥不可用时把所有未闭合会话回合永远标为运行中：否决，那会在远端运行器退出后仍让死回合一直转圈；校验 pid 的远端运行探测能区分存活的 detached 回合与真正的孤儿回合。

## Consequences

非桥远程回合可以挺过浏览器 WS 断开/刷新、共享 checkout 构建叠加配置写入触发的插件 HMR 重载，以及本机 DSH 宿主重启；它们会在远端正常写出 `turn/end` 并优雅关闭，保住子代理结果与回合存活期间的后台任务注册表。即使本机重启过，用户显式点击停止仍可通过 `cancel-session` 及时终止 detached 回合。运行暂存目录在活跃期间包含提示词文本与 base64 图片，因此以 0600 文件存放在 `$DSH_HOME` 下 0700 权限的目录中，并在完成后 30 分钟清理。升级前已由旧版本地宿主启动的回合不会被追溯改成 detached，需要重启本机 DSH 宿主加载新版插件后才会生效。

## Testing

`tests/remote-turn-launcher.spec.ts` 用真实生成的 shell 命令配合慢回合 stdio 假 `dsh`，在 prompt 进行中 `SIGKILL` 本地跟随器：远端 detached 运行器依然完成 `session/wait` 与优雅 `shutdown`，并向 `events.jsonl` 写入完成的 `final` 行。另一用例验证活跃运行探测与远端取消命令只作用于匹配的存活运行器，结束后返回空列表。`tests/remote-projects-manager.spec.ts` 覆盖存活 detached 回合跨新 manager 实例保持 `running: true`、在完成后（推进注入时钟越过缓存 TTL）回落 `false`，以及 `stopAllStreams` 脱离时不发出 cancelled 的 `turn_done`。`tests/remote-projects-routes.spec.ts` 覆盖 WS 关闭不取消回合而跨 socket 显式 `cancel` 仍生效。`tests/remote-projects-ui.spec.tsx` 覆盖断流时保持运行态并在重连快照后清除传输错误。
