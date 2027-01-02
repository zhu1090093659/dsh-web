# Agent Note: win_bash 空闲 shell 回收

Status: implemented

## Problem

`win_bash` 命令成功后会保留持久 bash，使后续调用继续看到原工作目录、环境、函数和历史。DSH Agent 在一轮对话转为空闲后也继续存活，以便用户随时续聊。因此 `agent/disposed` 不是普通的轮次完成信号，长期保留会话使用过的 shell 此前没有空闲寿命上限。

每个保留的本地 shell 还各有一个 Windows 子进程 runner。该 runner 每 10ms 检查一次直接进程与 Job 状态，直到托管范围变空，所以闲置会话会一直保留两个进程和周期性原生查询。

## Decision

- 插件提供 `idleTimeoutMs`，默认 600000ms。0 表示关闭空闲回收；非零合法值为 1000..86400000ms。生产挂载把解析后的值传入 `ShellRegistry`。
- 每个前台调用在进入串行队列之前取消 owner 的旧空闲计时器，只有最后一个运行中或排队调用结算后才布置新计时器。回调必须仍持有已登记的同一条计时器记录，并看到同一个存活 shell 且没有运行中命令，才允许回收。
- 空闲到期会销毁托管进程范围，包括该 shell 启动的后代。一次性重启提示保存在弱引用里，既记录状态丢失，也不会因为一个不再调用工具的 Agent 而形成强引用保留。
- 下一次结果把该提示加入 `stderr`；替换 shell 启动失败时，同一提示改为加入抛出的错误。两种情况都只消费一次提示。既有的会话销毁、超时、中止、shell 退出、沙箱降级和插件卸载路径保持不变。
- 计时器使用 unref，空闲计时器本身不能阻止宿主进程退出。显式销毁和整个 registry 销毁都会清除对应计时器。

## Alternatives considered

- 在 Agent 每轮转为空闲时销毁 shell 被否决：普通一轮可能包含多次独立工具调用，用户也期望目录与环境状态在这些调用之间保留。
- 仅等待 `agent/disposed` 被否决：该事件正确对应显式 Agent 销毁，而非对话完成，无法限制保留会话的进程数量。
- 只调整共享 runner 的轮询间隔不能作为主要修复：runner 属于 DSH subprocess provider，降低频率仍会让每个使用过的会话无限期保留一组 bash/runner。
- 全局 registry 扫描被否决，改为每个存活空闲 shell 一个 unref 计时器。记录身份与运行计数守卫直接完成到期回收，不需要周期扫描，也避免旧回调竞态。

## Consequences

- 默认本地持久 shell 在十分钟没有前台调用后被回收。之后的调用会透明创建替代 shell，但明确提示原当前目录、导出变量、函数和历史已经丢失。
- 回收会终止 shell 托管范围内的后代，包括用 shell `&` 启动的工作。通过 `run_in_background` 注册的命令拥有独立进程，不会随前台 shell 的空闲回收而结束。
- 需要无限期 shell 状态的运维方可设置 `idleTimeoutMs: 0`；单次调用超时和所有显式销毁路径仍然生效。
- 远端执行宿主保持一次性 `bash -c` 行为，不分配这个本地 registry 条目。

## Testing

- `packages/dsh-win-bash/tests/shell-idle.spec.ts` 使用确定性假时钟和内存帧协议子进程，覆盖精确到期边界、重新计时、忙碌命令保护、禁用回收、显式清理、下一次结果提示与替换握手错误提示。
- `packages/dsh-win-bash/tests/config.spec.ts` 覆盖默认值、0 关闭、下限与包含边界的上限。
- 包测试和类型检查连同既有真实载荷持久性与销毁套件运行新增用例；README 与决策记录三件套由文档门禁校验。
