# Agent Note: 看板 SSH 有界轮询并发与线性账本裁剪循环

Status: implemented

## Problem

`SshRunEngine` 原先每个轮询 tick 串行处理活跃运行，在远端日志字节未变化时仍要单独发远端 `status` 等探测，每个 run 每 2 秒付出 1~2 次串行 RTT；模拟 10 ms exec RTT、16 个活跃 run 且走 status+tail 时一轮要 32 次串行 `exec`。账本写入侧则存在重复序列化计算：`writePayload` 在部分未预检字节相等的调用路径上重写等价载荷，`trimSshLedgerPayload` 每丢弃一条最老 history 都 `history.slice(1)` 并对整个候选载荷重新 `JSON.stringify` + `TextEncoder` 测字节，使大 history 裁剪的字节序列化复杂度达到 O(N^2)。

## Decision

`SshRemote` 新增 `statusAndTail(ref, offset, limit)`，由 `src/core/launcher.ts` 的 `buildStatusAndTailCommand` / `parseStatusAndTailOutput` 支撑，在单次 `ssh.exec` 内依次执行 `status` 与 `tail` 并以固定分隔行 `\n__dsh_tb_ssh_status_tail__\n` 切分（所有插值路径过 `src/core/shell.ts`，tail 字节预算与 `limit` 不变）。若输出缺少分隔符（例如只执行首个动词的 scripted fake 传输），`statusAndTail` 内部自动回落分别调 `status` 与 `tail`。`SshRunEngine` 仅在 `typeof remote.statusAndTail === 'function'` 时走合并方法，否则分别调 `remote.status` 与 `remote.tail`，无 `statusAndTail` 的鸭子类型测试 remote 原样兼容。

`poll()` 改为共享 index cursor 的有界并发池，并发上限为 `min(options.pollConcurrency ?? 4, jobs.length)`，保留 `polling` 重入保护、单 run 异常捕获与 `finally` 单次汇总发布；单 run 内部的状态判定、取消、结算与追问逻辑不变。跨 run 的远端 SSH 读取并行，而同步 `integration.write` 在 Node 事件循环上 run-to-completion 天然逐个执行（已只读核实 `dsh-task-board` 的 `writeIntegration -> saveTaskRecord -> commit` 全程无 `await`，用 `writeFileSync`+`fsyncSync`+`renameSync` 原子提交），且每个 run 对应不同 `taskId`。

`writePayload` 在写入前读取实时 `integration.read(taskId)`，双方经 `readHostPayload` 规范化并走 `writeHostPayload(..., 0)` 序列化（对齐 `version`、剔除自动 `updatedAt`）后比较 JSON 字符串，完全相同则跳过 `integration.write`；任何真实字段差异、首次写入或外部改板都照常写入。`trimSshLedgerPayload` 用游标替代逐步 `history.slice(1)`，按每个被丢弃元素精确测一次的 JSON UTF-8 字节数加非末元素 1 字节逗号递减缓存总字节数，未丢弃元素不重复测，丢弃顺序、返回对象与 `JSON.stringify` 字节与旧实现完全一致。

## Testing

`tests/poll-tick-pbt.spec.ts` 覆盖：稳态连续 tick 零写且落盘 JSON 逐字节不变、变化运行精确写；合并路径每个活跃 run 变更 tick 远端 `exec` 从 2 降为 1（6 run `12 -> 6`）且与 split 回落的账本和日志窗口 `deepStrictEqual` 相等，并覆盖无 `statusAndTail` 鸭子 remote 回落；100 组 PRNG offset/limit 边界（多字节字符、tag 碰撞、缺分隔符回落）`toStrictEqual`；30 个活跃 run 并发峰值恰为 4；80 组 PRNG 到达顺序对比 1 并发与 4 并发结果一致；`forAll`（`runs = 400`）将 `trimSshLedgerPayload` 与独立参考实现做 `toStrictEqual` 和 `JSON.stringify` 全等对拍；等价载荷跳写与真实/外部变化照常写。`dsh-task-board-ssh` 全量测试通过（37 文件 337 用例）。

`benchmarks/ssh/perf-taskboard-poll.mjs` 使用真实 `SshRunEngine`（16 活跃 run、10 ms 模拟 exec RTT、每次写入整本序列化约 500 KB 的内存账本），并附明确标注「每次跑 status+tail 且每次写账本」的旧参考 `legacyBaseline` 作对照，计时外校验 `JSON.stringify` 字节相等与 `deepStrictEqual`。实测表格见 [benchmarks/ssh/README.md](../../../../../../benchmarks/ssh/README.md)。

## Alternatives considered

给 `integration.write` 外套异步 Promise 链被否决：同步账本提交在事件循环上本就 run-to-completion 串行执行，套 Promise 链会破坏 `writePayload` 同步返回布尔值的契约并推迟落盘。

把同一 tick 多个 run 的更新合并成一次跨卡 `HostTaskLedger` 事务被暂缓：`HostTaskLedger` 位于本包边界外的 `packages/dsh-task-board`，扩展服务面只暴露按卡写入的 `integration.write`；跳过等价写加有界并发已拿下主要稳态收益且不改他包。

默认轮询并发超过 4 被暂缓：4 在 SSH 通道并发扇出与单机 sshd 连接压力之间较均衡。

## Consequences

相对真实 `SshRunEngine` 串行 split 基线（`pollConcurrency: 1`），10 ms 模拟 RTT 下冷变更 tick 从 32 次 `exec` 降到 16 次、中位耗时从 340.90 ms 降到 46.12 ms（7.39x）；稳态 tick 从 164.10 ms 降到 42.56 ms（3.86x，真实基线本就 0 写）。50 条 history 的载荷裁剪中位耗时从 1.837 ms 降到 0.781 ms（2.35x），输出逐字节不变。跨 run 合并为单次 `HostTaskLedger` 事务仍是未来可在 `dsh-task-board` 侧增补 API 的方向。改动在宿主半区，需重启 DSH 服务后生效。同域 runner 与裁剪加固见 [Task board SSH runner process identity and linear ledger text bound](2026-12-21-task-board-ssh-runner-identity-and-ledger-trim.zh.md)。
