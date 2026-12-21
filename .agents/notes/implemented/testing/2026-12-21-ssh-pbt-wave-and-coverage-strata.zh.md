# Agent Note: SSH PBT 波次、反假 PBT 规则与三档验证口径

Status: implemented

## Problem

审计 1.4 与第 4 节发现，205 个独立缺陷根里当时只有 M=27 个（13.17%）有非平凡的属性测试或穷举模型覆盖；同时若干挂 PBT 名的测试是空泛的：只测 StringDecoder 或 path.basename 不碰 SUT、生成 count 个完全相同常量字符串、断言弱到恒返回 undefined 的变异体也能通过，或者 pbt.ts 丢 shrink 且未拦截 async 谓词直接假绿。另一方面 11 个根属于类型/SDK/工程门禁（应由 tsc 和依赖/AST 门禁承担），29 个根是纯 CSS/视口布局（jsdom 没有布局几何）。

## Decision

在内核加固（437425cdd、7943d059d）之后，按用户确认的三档口径做 PBT，不把所有根硬塞进 forAll：

- 第一档逻辑根：绑定真实导出 SUT 的非平凡属性或确定性穷举模型，配独立参考预言机；本波新增的 PBT 在每个 `it` 内附 2 条具体错误变异输出的负断言，让 CI 每次运行都机器验证预言机非恒真。生成器显式混入边界触发形态（空串、纯空格、前导 -、0/负数/MAX_SAFE_INTEGER、hex 与科学计数串、CRLF、多字节 Unicode 转义码点、超长串），自定义 Arbitrary 提供 shrink；异步属性用 createPrng 固定 seed 的显式 for 循环内 await，绝不把 async 传给 forAll。
- 第二档类型/契约根（a 类）：交给 `pnpm typecheck`（tsgo）、`pnpm runtime-deps:check`、family-host-dependencies 与 family-dsh-engines 测试，以及 `packages/dsh-task-board-ssh/tests/contract-surface-pbt.spec.ts` 的 AST 对齐检查（DshSshService 可选 openChannel 与 DshSshChannel on* disposer 类型）。
- 第三档纯 CSS 根：像 computeSidebarMenuFrame 这样的纯几何函数保留 forAll 属性测试；DOM/CSSOM 规则用 jsdom 与 lightningcss 导出键检查；8 个高价值纯 CSS 根由 `benchmarks/ssh/css-geometry-properties.mjs` 的真实 CDP 视口几何场景覆盖（见 2026-12-21-ssh-css-cdp-geometry-property-scenes.zh.md）。

K 卡波次派了 8 个只写测试的并行子代理（各自独立新测试文件，src 归 Lead 修改）。20 张规格卡 K01-K20 全部覆盖：K01、K03-K07 在 pbt-menu-and-lifecycle-wave.spec.ts；K08、K09、K11 在 pbt-tunnel-and-pool-wave.spec.ts；K10、K12、K13 在 pbt-stream-terminal-sftp-wave.spec.ts；K14、K18、K20 在 pbt-store-and-summarize-wave.spec.ts；K16、K17 在 pbt-mount-image-mirror-wave.spec.ts；K15 在 pbt-core-pure-wave.spec.ts；K02 已由 session-parser-context-pbt.spec.ts 覆盖，K19 已由 detached-cancel-marker-pbt.spec.ts 和 remote-scripts-hardening-pbt.spec.ts 覆盖。pbt-host-and-adapters-wave.spec.ts 与 pbt-agents-guards-wave.spec.ts 补模块逻辑根。审计 1.4 点名的 5 处旧假 PBT/弱断言也在提交 5a261c566 中修掉。

## Testing

以下是对 bd8d95738 到统计时代码提交之间新增测试文件的程序精确统计（用 git diff --diff-filter=A 枚举，按字面 it( 切分计数；propCount 统计直接调用 forAll( 或 createPrng( 的 it 数）：

- 新增测试文件数：25 个；其中 `it` 用例总数 217 个，其中直接调用 forAll( 或 createPrng( 的 `it` 为 153 个（其余为同文件内的确定性边界穷举矩阵或 jsdom 轨迹场景测试）。
- K01-K20 规格卡映射 20/20 落地到可执行测试文件。本波 8 个文件各自 vitest、test-standards --check、oxlint --deny-warnings 均 exit 0，所属包 tsgo --noEmit 均 exit 0（全仓门禁在 Lead 最终验收统一跑）。
- 本轮 PBT 预言机在 src 新抓到并已修复的真实反例：HostStore 文件缓存缺 inode 身份导致等尺寸同 mtime 原子 rename 返回旧缓存（83c94e4be 修复并在 pbt-store-and-summarize-wave.spec.ts 钉测试），gateHarnessDraft 裸对象赋值吞掉合法 __proto__ env 键（6b62b1bab 修复并在 pbt-agents-guards-wave.spec.ts 钉测试）。审计 C-01..C-25 的逐条状态记录在 benchmarks/ssh/invariant-register.md（25 条中 23 条已修复，含 C-18/19/20 在 963527a0d 修复、C-11 在 f957ccf11 钉属性；C-16 按共享多路复用协议权衡如实保留并说明，C-21 如实记为模型未证实项而非线上已证实 bug）。

新增测试文件与精确用例计数：

| 测试文件 | it 总数 | 含 forAll( 或 createPrng( 的 it 数 |
| --- | ---: | ---: |
| `packages/dsh-agents/tests/harness-log-fetch-pbt.spec.ts` | 4 | 1 |
| `packages/dsh-agents/tests/harness-session-transport-pbt.spec.ts` | 1 | 1 |
| `packages/dsh-agents/tests/harness-ssh-process-pbt.spec.ts` | 6 | 1 |
| `packages/dsh-agents/tests/pbt-agents-guards-wave.spec.ts` | 14 | 14 |
| `packages/dsh-ssh/tests/channel-pool-guards-pbt.spec.ts` | 11 | 3 |
| `packages/dsh-ssh/tests/detached-cancel-marker-pbt.spec.ts` | 2 | 1 |
| `packages/dsh-ssh/tests/mirror-official-invariants-pbt.spec.ts` | 9 | 4 |
| `packages/dsh-ssh/tests/pbt-menu-and-lifecycle-wave.spec.ts` | 15 | 15 |
| `packages/dsh-ssh/tests/pbt-mount-image-mirror-wave.spec.ts` | 15 | 15 |
| `packages/dsh-ssh/tests/pbt-store-and-summarize-wave.spec.ts` | 15 | 15 |
| `packages/dsh-ssh/tests/pbt-stream-terminal-sftp-wave.spec.ts` | 14 | 14 |
| `packages/dsh-ssh/tests/pbt-tunnel-and-pool-wave.spec.ts` | 15 | 15 |
| `packages/dsh-ssh/tests/read-session-abort-refcount-pbt.spec.ts` | 3 | 3 |
| `packages/dsh-ssh/tests/remote-scripts-hardening-pbt.spec.ts` | 17 | 2 |
| `packages/dsh-ssh/tests/session-parser-context-pbt.spec.ts` | 3 | 2 |
| `packages/dsh-ssh/tests/session-tail-incremental-pbt.spec.ts` | 5 | 4 |
| `packages/dsh-ssh/tests/sftp-parallel-pbt.spec.ts` | 8 | 1 |
| `packages/dsh-ssh/tests/terminal-close-invariants-pbt.spec.ts` | 4 | 2 |
| `packages/dsh-ssh/tests/transport-lifecycle-pbt.spec.ts` | 5 | 2 |
| `packages/dsh-ssh/tests/worker-cache-startup-pbt.spec.ts` | 4 | 1 |
| `packages/dsh-task-board-ssh/tests/contract-surface-pbt.spec.ts` | 4 | 2 |
| `packages/dsh-task-board-ssh/tests/launcher-process-pbt.spec.ts` | 6 | 2 |
| `packages/dsh-task-board-ssh/tests/pbt-core-pure-wave.spec.ts` | 15 | 15 |
| `packages/dsh-task-board-ssh/tests/pbt-host-and-adapters-wave.spec.ts` | 15 | 15 |
| `packages/dsh-task-board-ssh/tests/poll-tick-pbt.spec.ts` | 7 | 3 |

## Alternatives considered

仅凭汇总 it 数量就宣称 128 个 c 根与 10 个 d 根 100% 都已有专属属性测试是不诚实的：205 根分类里仍有少数子根拆分项由定向样例测试钉住而非专属属性，这里如实写明而不虚报通过率。强行把所有样例测试删掉改成 PBT 也被否决——保留有效回归测试、定向治理被点名的假 PBT 更有利于行为安全与 test-standards 棘轮。

在 CI 里对每条属性反复 checkout 历史提交做旧码 override 回放也被否决（慢且脆弱）；改为每个 it 内永久保留负向变异断言，CI 每次运行直接验证。

## Consequences

K01-K20 每张规格卡现在都有可执行回归属性，波次属性在每次 CI 运行自证非空泛，benchmarks/ssh 下的矩阵、不变量登记册、精简清单与 README 已同步校准为真实标签与实测数据。相关：[2026-12-21-pbt-kernel-shrink-and-async-guards](./2026-12-21-pbt-kernel-shrink-and-async-guards.zh.md) 与 [2026-12-21-ssh-css-cdp-geometry-property-scenes](./2026-12-21-ssh-css-cdp-geometry-property-scenes.zh.md)。
