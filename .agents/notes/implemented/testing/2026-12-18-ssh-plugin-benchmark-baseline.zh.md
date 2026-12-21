# Agent Note: SSH 插件基准基线

Status: implemented

## Problem

SSH 相关插件（`packages/dsh-ssh`、`packages/dsh-task-board-ssh`，以及后来加入的 `packages/dsh-agents` SSH harness runner）此前没有可复现的性能基线，100 倍提速与删减一半代码的目标无法度量或跨改动比较。两处热路径明显昂贵：远程索引探测为了读取首行头信息而完整解压每个 zstd 压缩会话日志；`parseSessionJsonl` 在每个 `turn/end` 扫描整个条目列表。

## Decision

新增 `benchmarks/ssh/run.mjs`：独立、确定性的基准运行器，用仓内 TypeScript 编译器转译源码，覆盖 23 个场景，包括会话解析与分页、终端回滚缓冲、侧栏排序、内嵌远程索引与会话读取脚本、常驻 worker 稳态、冷启动与大帧行缓冲（`worker.frame.large`），持久化快照冷启动快路径、主机存储读写、任务看板的账本、启动器与目标解析路径，以及 dsh-agents SSH harness runner 的 shell 引用、文本截断、probe 与 start/status 路径。合成夹具创建在系统临时目录并在退出时删除；不触碰真实 SSH 主机、凭据、钥匙串或 `~/.dsh` 数据。`pnpm bench:ssh` 为快捷命令。基线记录在 `benchmarks/ssh/baseline.json`，摘要见 `benchmarks/ssh/README.md`。

度量口径：100 倍目标按同一场景、同一台机器改动前后的中位数比较，要求至少一条真实端到端路径达到 100 倍，其余场景逐项报告实测倍率。常驻 worker 稳态承担这条 100 倍结论；字面上的 100 倍冷启动低于实测的进程启动下界（预算 0.96 ms，对空 `node` 启动 46.36 ms、空 `/bin/sh` 1.16 ms），因此冷启动目标取可实现的持久化快照快路径，下界证明记录在 `benchmarks/ssh/README.md`。删减目标按两个包 git 跟踪行数计算（基线 66,883；src 42,146；tests 23,869），可包含不必要的测试与样式文件，前提是测试、类型、lint、文档、i18n、emoji 门禁全绿且不删除行为。

## Baseline

在 Node v26.13.1、linux-x64、Intel Core i5-13500HX、提交 `7e57626093eb` 上：`session.parse.1k` 15.07 ms，`session.parse.6k` 437.40 ms，`session.parse.12k` 1568.17 ms，`session.slice.page` 0.07 ms，`terminal.scrollback` 15.92 ms，`client.flat-order` 0.78 ms，`probe.index` 95.62 ms，`probe.index.unchanged` 47.71 ms，`session.remote-read` 115.47 ms，`store.summaries.1000` 1.69 ms，`store.update` 1.61 ms，`taskboard.ledger.trim` 0.17 ms，`taskboard.launcher.build` 16.81 ms，`taskboard.target.parse` 1.45 ms。`dsh-ssh` 有 43 个测试文件 / 454 个通过测试，耗时约 21 秒；`dsh-task-board-ssh` 有 28 个测试文件 / 269 个通过测试，耗时约 2.8 秒。

## Alternatives considered

用 Vitest Bench 跑这些测量会把计时绑定到测试运行器的转译、隔离与报告开销，子进程场景也难以贴合它的模型。独立运行器让比较面更小、输出可复现。

只对纯辅助函数做微基准会漏掉内嵌远程脚本，而探测与会话读取的真实成本正落在那里。因此本套件以真实 `node -` 子进程运行这些脚本，并沿用与 SSH 上相同的帧式 stdin/stdout 协议。

直接对线上 `~/.dsh` 存储做基准会包含私有会话数据，并随日常使用漂移。合成夹具提供确定性输入与稳定比值，代价是绝对时间与真实远端不同。

## Consequences

本套件是显式的开发者命令，不是 CI 计时门禁，因为共享 CI 运行器上的墙钟中位数噪声较大。绝对数值受 CPU、Node 版本与机器负载影响；契约只认同一台机器的改动前后比值。这些包的性能或体积结论都应引用本套件，并在解析器、探测脚本、客户端渲染或存储改动后重跑。冷启动快照快路径另有 `probe.cache.cold`/`probe.cache.stale` 与 `probe.worker.cold` 场景；常驻 worker 与冷启动数据记录在 `after.json` 与 README 表格中。
