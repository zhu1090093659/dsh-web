# Agent Note: 智能体插件基准基线

Status: implemented

## Problem

`dsh-agents` 与四个官方 Harness 适配器此前没有专属的可复现性能基线，100 倍优化、不回退和生产源码减半的结论缺少共同测量面。task-board 与 SSH 套件提供了可复用先例，但没有覆盖智能体名册、持久会话实时视图、原生协议分帧或 Codex 配置解析。

## Decision

新增 `benchmarks/agents/` 与 `pnpm bench:agents`。独立运行器使用仓内编译器转译生产 TypeScript，以确定性合成夹具在计时区外完成 setup，记录原始样本、中位数、nearest-rank p95 与输出 checksum。正确性校验和 checksum 均在计时区外执行。首批 7 个场景覆盖不同分块大小的 NDJSON 分帧、跨块 UTF-8、多行输入、2,000 成员 Team 名册、16 会话无变化实时序列化和 7,000 键 Codex TOML 解析。

比较契约是同一场景、同一台机器和同一 Node 版本。`--compare` 报告墙钟与进程 CPU 的中位数/p95 倍率并拒绝 checksum 变化。计时标记只作诊断，不单独充当门禁，因为开发期间无关负载已显著移动同一份代码的结果；最终验收使用基线/当前交错运行。选定的 100 倍目标必须在交错比较中让中位数与 p95 同时达标，否则保留具体下界反例。单一场景提速不能表述为整个产品提速 100 倍。模型、网络、外部 CLI 与 socket 成本不会从端到端结论中静默消失；它们不在这些受控场景内，需要独立集成证据。

基线记录于 `benchmarks/agents/baseline.json`，摘要见 `benchmarks/agents/README.md`。[历史缺陷台账](../../../../benchmarks/agents/bug-fix-matrix.md)、[不变量登记册](../../../../benchmarks/agents/invariant-register.md)与[删减审计](../../../../benchmarks/agents/prune-candidates.md)共用同一冻结源码范围；随机 PBT 与视觉代理不计入已完成的形式证明。`interleaved.mjs` 以 ABBA 基线/当前进程顺序汇聚原始样本，并拒绝 checksum 漂移。体积分母是五包 git 跟踪生产 TypeScript、TSX 与 CSS 的 28,198 条 `wc -l` 行；生成同步副本、测试、文档和构建产物均不计入。

构造合法的 16 会话 live 夹具时发现独立的准入计数缺陷：成功启动没有释放 `starting` 预约。Harness 架构 owning note 记录该不变量与固定 seed 的公开 API 回归属性；基线固定在修复提交 `5b47b0e2b75fc06cfacd7092953b84ddc0f9481e`，避免夹具继续依赖提前淘汰。

## Baseline

在 Node v26.13.1、linux-x64、Intel Core i5-13500HX 上，中位数 / p95 分别为：`reader.ndjson.3mib.4k` 136.253 / 165.893 ms、`reader.ndjson.3mib.64k` 7.775 / 10.442 ms、`reader.ndjson.utf8-896k.4k` 9.920 / 26.107 ms、`reader.ndjson.small.20k` 4.486 / 6.826 ms、`prompt.team-context.2000` 72.269 / 74.423 ms、`harness.live.serialize.16x300.stable` 8.484 / 9.039 ms、`codex.profile.parse.7000` 4.534 / 5.294 ms。

最终五轮 ABBA 对比记录于 `benchmarks/agents/after.json`。稳定 live 序列化在 checksum 不变的前提下达到墙钟中位数 / p95 385.28x / 357.44x，进程 CPU 中位数 / p95 462.65x / 415.78x。Team context 的墙钟中位数为 46.18x，并保留实测格式化下界；保留 Buffer 快照的 NDJSON 在 3 MiB / 4 KiB 场景为墙钟中位数 / p95 73.20x / 32.14x，不宣称端到端 100 倍。其余 reader 路径均有改善且无实质回退，未优化的 Codex parser 保持在 1 倍附近。最终生产源码为 27,713 行，较基线净减 485 行；在不损失行为的约束下距 50% 目标仍差 13,614 行。

## Alternatives considered

使用 Vitest Bench 会把结果耦合到测试转译与报告，也不能提供本仓需要的独立前后对比 JSON 契约。因此复用 task-board 与 SSH 的独立运行器模式，并增加 p95、进程 CPU 与 checksum。

只测完整外部 CLI 会话会混入供应商时延与进程调度，无法隔离算法改进。本套件测量具名生产接缝，并明确写出排除的成本。

只测孤立辅助函数会漏掉管理器与序列化的组合路径。live 场景用内存传输和驱动组合真实会话管理器，并包含响应序列化；后续路由与 native-mirror 场景应保持同样明确的边界。

按磁盘全部文件计数会纳入 git-ignored 同步副本，把源码基线高估 2,568 行。删减目标只计算 git 跟踪的生产源码。

## Consequences

这些包的性能与体积结论必须引用可重跑产物，而不是估算。共享 CI 的负载会改变绝对墙钟，因此本套件不作为共享 CI 计时门禁；每份结果保留原始样本与环境元数据。新增或修改生产热路径时，需要补充等价场景并保持输出 checksum 契约。
