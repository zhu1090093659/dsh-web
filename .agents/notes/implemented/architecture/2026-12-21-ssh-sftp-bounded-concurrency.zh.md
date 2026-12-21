# Agent Note: SFTP 有界传输并发与目录并行上传

Status: implemented

## Problem

`DEFAULTS.sftpConcurrency` 原为 `8`，覆盖了 ssh2 自身的默认窗口 `64`；`sftp.ts` 只向 `fastPut`/`fastGet` 传 `{ concurrency, step }`（`chunkSize` 沿用 ssh2 默认 32 KiB）。在 5-20 ms RTT 的高延迟链路上，16 MiB 传输用 8 个在途 32 KiB 块（256 KiB 窗口）喂不满带宽时延积，而且目录上传用 `for (const rel of files) await fastPut(...)` 严格串行。目录去重原先用「已建目录 `Set`」，并发化后多个同目录文件会同时通过 `Set.has` 检查造成 check-then-mkdir 竞态。另外外层下载已经调用过一次 `sftp.stat` 查大小/目录/上限，`fastGet` 内部仍重复做一次 `fstat`。

## Decision

`DEFAULTS.sftpConcurrency` 改为 `64`（`chunkSize` 32 KiB，单路传输在途块缓冲峰值约 64 x 32 KiB ≈ 2 MiB）。`sftp.ts` 把 `engine.opts.sftpConcurrency` 归一为 `1..256` 整数（非有限数取 `64`），显式传 `1` 等小值保持原值。递归目录上传改走导出的有界并发函数 `mapWithConcurrency(files, 4, ...)`：用共享 index cursor 领取任务，按 `results[index]` 写入各项字节结果，因此汇总字节与返回顺序严格与输入 `files` 顺序一致、不受完成先后影响。任一文件失败时记录首个原始 `Error`、worker 停止领取新任务、等所有已启动 worker 落定后再抛出同一原错误，保证零 unhandledRejection 也不在传输仍在途时提前关通道。

目录去重改为 `Map<string, Promise<void>>`（祖先目录按记忆化链先父后子确保存在，保留 `stat` 快路径与 `sftp.mkdir` 参数不变）：并发请求同一目录共享同一个 Promise 引用；失败时仅当 `map.get(dir) === pending` 才删除该键，避免缓存住 rejected Promise 导致后续无法重试。下载把外层已拿到的 `stat.size` 作为 `fastGet` 的 `options.fileSize` 传入（不新增任何 `stat`），使 ssh2 `fastXfer` 在 `fileSize > 0` 时跳过内部 `fstat`（0 字节空文件因 ssh2 判断 `> 0` 仍会走内部 stat）。

## Testing

`tests/sftp-parallel-pbt.spec.ts` 用可控内存 fake `sftp` 传输测真实 `sftp.ts` 函数（观测真实在途并发数而非墙钟）：32 文件上传并发峰值恰为 4、乱序完成仍按原序返回、每目录 `mkdir` 恰 1 次；`forAll`（`runs = 120`）随机目录树等价；第 5 个文件注入失败时停止新任务、排空已启动任务并以原 `Error` 拒绝且零 unhandledRejection；`mkdir` 失败后重试成功；`fileSize`/`concurrency`/clamp 透传正确。既有 `engine.test.ts`（含真实本机 sshd 传输与显式 `concurrency = 1`）、`connection-pool.test.ts` 与服务测试全部通过。

`benchmarks/ssh/perf-sftp.mjs` 在确定性离散事件虚拟 RTT 时钟上驱动真实 `sftp.ts` Promise 池，计时前先断言新旧字节/目录/返回值等价、`fstat` 次数 `1 -> 0` 与并发上限 `<= 4`。结果为 16 MiB put `5.00x`（5 ms 与 20 ms RTT 均 5.00x）、16 MiB get `6.18x`（`fstat` 消除）、32 小文件上传 `2.95x`，完整数字见 [benchmarks/ssh/README.md](../../../../../../benchmarks/ssh/README.md)。

## Alternatives considered

把目录文件级并发提高到 16 或 64 被否决：高单文件块窗口叠加大量并发文件会成倍放大 socket 窗口压力与 sshd 通道/缓冲争用，收益却很小。

用无上限 `Promise.all(files.map(...))` 被否决：大目录会瞬间打开数百路 `fastPut` 流，耗尽通道与内存上限。

对原本没调过 `stat` 的路径额外补一次 `stat` 来传 `fileSize` 被否决：那只是把一次 `fstat` RTT 换成一次 `stat` RTT，净收益为零。

## Consequences

高 RTT 链路上的大文件 SFTP 传输每个往返搬运更多数据（虚拟 RTT 模型中约 5-6x 吞吐），目录多文件上传最多 4 路并行且每个目录只建一次。每路活跃传输的内存增量有界在约 2 MiB 块缓冲。并行时 `onProgress` 事件按完成先后交错发出（每条仍带各自 `file` 标识）。改动位于宿主 bundle，需用户重启 DSH 服务后生效。相关基准设施见 [SSH plugin benchmark baseline](../testing/2026-12-18-ssh-plugin-benchmark-baseline.zh.md)。
