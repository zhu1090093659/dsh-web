# Agent Note: 远程会话运行状态跟随宿主桥接存活状态

Status: implemented

## Problem

远程 DSH 宿主在一轮进行中停止（或回退 headless 回合被中止）时，会话日志与投影缓存里会留下一个未关闭的回合。本地插件只从该未关闭回合读取 `running`，于是即使远端 DSH 宿主没有运行，侧栏转圈、会话页头「实时回传中」和输入框停止按钮也一直卡在运行态。点击停止会发送 `cancel-session`，失败并显示 `remote DSH host is not running` 错误条，但不会清除运行态；客户端仍把会话当作运行中，新 prompt 因此被排队而不是发送。

## Decision

远端探测在报告 `hostTurnAvailable` 前先用 `hello` 请求验证宿主回合 socket，残留的 socket 文件不再被当作存活桥接。`RemoteProjectsManager` 在每个活跃本地回合上记录所属会话 id，并把会话运行状态解析为「日志回合未关闭 且（存在拥有该会话的活跃本地回合，或存在拥有该会话的存活远端 detached 运行，或存活宿主的 `session-states` 应答把该会话标为运行中）」。宿主级 `hello` 不能证明每个历史未闭合回合都在执行：全量与 unchanged 设备同步都会收集未闭合会话 id，批量查询桥接的 `session-states` 操作并并行探测 detached runner，然后再调和摘要；按会话记录的宿主应答也用于 `readSession` 页面与 watch 轮询。旧版桥接或状态探测失败时保守沿用原有宿主可用性回退，不会清除无法确认的工作。存活的远端 detached 运行通过 `buildActiveRemoteTurnsCommand` 读取 `$DSH_HOME/dsh-ssh-turns/*/status.json` 并校验进程 pid 存活来发现，按别名缓存 5 秒（仅探测成功时更新缓存与 TTL，探测失败保守保留原运行态），并在调和页面或同步未闭合会话前按需刷新（见 [远程回合生命周期与传输解耦](2026-12-19-ssh-remote-turn-transport-decoupling.zh.md)）。当宿主桥接调用（取消、侧栏 fork 或失败的宿主 prompt 尝试）报告桥接不可用时，管理器立即把快照标记为不可用并清除非本地回合的 running 摘要。

watch 轮询每次都会重新评估存活状态，即使会话文件没有变化也会在存活判定回落空闲时发出 `running: false` 的 delta，让客户端清除会话页头、输入框停止按钮和侧栏转圈。unchanged 的 `readSession` 页以调用方最近一次已知 `previousRunning`（再回落解析 LRU、最后回落 false）为底并在桥不可用时先 best-effort 调 `refreshDetachedRuns`、再统一经 `reconcilePageRunning` 调和（探针失败不提前 return），因此 LRU 被淘汰或未写入时不会把仍在运行的会话误报为空闲，而宿主桥丢失与 detached 运行的活性调和仍然生效。watch 条目持有由 `stopWatch` 中止并传入 `readSession` 的 `AbortController`；去重合并的在途 `readSession` 任务持有内部共享 `AbortController` 并按引用计数管理：单个调用方取消只释放自己的等待，只有最后一个消费者释放或 `invalidateAlias`/`dispose` 中止该条目时才会中止底层 worker 或 `execStream` 传输。活跃的本地回退回合在结束或被中止前保持运行，之后日志里孤立的未关闭回合会回落为空闲。

## Alternatives considered

沿用只看未关闭回合的规则被否决：写入进程死亡会让会话在界面里永远显示运行中，并阻止新的 prompt。

把存活宿主桥接当作所有未关闭回合都在运行的证明被否决：一个活跃 DSH 进程可以同时拥有许多已经结束的历史会话，unchanged 索引指纹会让这些缓存摘要无限期转圈。

只在客户端处理 `cancel-session` 失败来清除 running 被否决：只有取消失败后才能恢复，而且下一份陈旧快照或 delta 会再次把 running 设为 true，侧栏摘要也仍然陈旧。

只要宿主桥接不可用就把所有未关闭回合当作空闲被否决：回退 headless 回合在没有宿主桥接的情况下运行，活跃的本地回合必须继续保持运行状态。

## Consequences

远端宿主在回合中途停止时，即使会话文件没有变化，会话也会回落为空闲；取消失败仍显示宿主未运行错误条，但停止按钮与侧栏转圈会在下一次 watch 轮询清除。设备同步的侧栏摘要也会一并对齐。从未暴露宿主回合 socket 的远端 DSH 宿主（例如 Windows 或未安装本插件的宿主）会被视为没有存活的宿主回合，因此只在该宿主自身界面里运行的回合会显示为空闲；活跃的本地回退回合仍显示为运行中。存活远端宿主不会再为自身控制器已判定空闲的会话保留缓存转圈，unchanged 索引应答也一样；detached 与旧版桥接回退仍保持保守语义。测试覆盖 hello 存活检查、孤立回合的 watch delta、按会话宿主状态应答、unchanged 索引调和，以及回退回合运行期间保持状态、取消后回落空闲。查看端与拥有端设备都需要重新构建并重启 DSH 宿主，才能加载新的管理器与桥接操作。
