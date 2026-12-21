# Agent Note: 看板 SSH 启动器进程身份核对与账本文本线性截断

Status: implemented

## Problem

`dsh-task-board-ssh` 的远端启动器原先只用数字 `pid` 文件加 `kill -0` 判活和发取消信号。已退出的 wrapper PID 被其它进程复用时，`status` 把旧 run 报为运行中，`cancel` 可能把信号发给无关进程。在远端没有外部 `setsid` 二进制（如 macOS）时，wrapper 不自成进程组：按进程组杀会误伤调用者进程组，只杀 wrapper 又会把内部 agent 孙辈进程留成孤儿。另外 `src/core/ledger.ts` 的 `boundText` 先对整个字符串分配 `Array.from(text)` 再切到 `max`，在超长 error/summary 字段上做有界裁剪却是 O(文本长度) 的工作与内存分配。

## Decision

`__exec` wrapper 启动时在写 `pid` 旁同时写 `pid.start`：Linux 从 `/proc/<pid>/stat` 最后一个 `)` 之后解析第 22 字段（`starttime`）并排除 `Z`/`X` 僵尸状态，非 Linux 回落到 `ps -o lstart= -p <pid>`。共享的 `run_alive` 先查 `kill -0`，在 `pid.start` 存在且非空时要求当前启动签名一致并排除僵尸；无 `pid.start` 的旧运行目录保留原 `kill -0` 行为。`status` 保持既有 `state=running` / `state=lost` 行格式（`parseLauncherStatus` 不变），`start` 幂等重入使用同一判活谓词。

`cancel` 只在实时核对的 PGID 等于目标 pid（确为进程组组长，即 `setsid` 情形）且 `run_alive` 通过时才对负 PGID 发信号。否则绝不向负 PGID 发信号（无 `setsid` 时那是调用者的进程组），而是经 `/proc`（非 Linux 回落 `ps`）枚举成员/后代 PID，按子先父后排序，每次发 TERM 前以及超时升级路径发 KILL 前都用 `start_of` 重新核对各 PID 启动签名，并清理临时列表文件。

`boundText` 改为用 `for (const ch of text)` 按码点迭代拼接前缀并达到归一化上限即停：非负上限在第 `max` 个码点后即停、不扫余下整串；负上限先统计总码点数以对齐 `slice(0, max)` 的负索引语义；`NaN` 对应上限 0。

## Testing

`tests/launcher-process-pbt.spec.ts` 在真实 `/bin/sh` 下以不含 `setsid` 的 PATH 运行脚本，验证 wrapper 与多层孙辈（含忽略 SIGTERM 的孙辈）在取消后退出而同组无关进程存活，测试 PID 复用时返回 `lost`/`not-running` 且不杀无关 PID，验证无 `pid.start` 旧目录回落、`runId` 幂等与 tail 流程，并用 `forAll` 差分属性（`runs = 400`）对任意 Unicode 与 `max` 值把 `trimSshLedgerPayload` 文本裁剪结果与 `Array.from(text).slice(0, max).join('')` 比对。`dsh-task-board-ssh` 全量 vitest 测试通过，`parseLauncherStatus` 契约测试未改且全过。

## Alternatives considered

无条件按 wrapper 负 PGID 杀进程被否决：无 `setsid` 时 wrapper 与调用 shell 同组，会杀掉调用者自身进程组和 SSH 会话。

要求远端用 bash 专有 subreaper 或 tmux 清理进程树被否决：启动器契约限定远端只用 POSIX `sh` 与常见用户态工具，不引入 tmux/systemd 依赖。

用 UTF-16 `slice(0, max)` 截断 `boundText` 被否决：会拆断 UTF-16 代理对；按码点迭代既保持字符边界，又把非负 `max` 的工作量控制在 O(min(n, max))。

## Consequences

运行目录新增一个启动器自管的 `pid.start` 文件；读取 `status`/`start`/`cancel` key=value 行的调用方看到的格式不变，无 `pid.start` 的旧目录保持兼容。无 `setsid` 主机的取消现在会回收孙辈进程而不是留下孤儿 agent 进程，账本裁剪也不再为大字符串分配整串码点数组。这是宿主侧脚本变更：受影响远端主机会在下次运行时收到新脚本，远端机器无需重启；本机插件宿主 bundle 更新遵循正常 DSH 服务重启规则。
