# dsh-agents 隐式不变量与形式化证据登记册

范围：`dsh-agents` 与四个官方 Harness 适配器的 git-tracked 生产源码。基线从 `424eae48ef76e39de3c4c9d5283f00ea1ddbf6d4` 开始；后续改动以各条目的提交和测试为准。固定 seed 的随机属性测试用于高覆盖反例搜索，但不冒充无限输入域的数学证明。

## 证据等级与完成条件

- `bounded-proof`：明确有限输入/操作域被逐项穷举或 BFS 执行，并列出边界。
- `inductive-proof`：有逐字节/逐操作归纳或代数论证，另有机器测试钉住实现细节；外部系统行为仍受假设约束。
- `seeded-pbt`：有确定性随机属性与 shrinking，但尚不构成形式证明，仍是本目标的核销缺口。
- `example-only`：只有示例、集成或静态检查证据，仍需模型化。
- `counterexample-fixed`：已找到最小反例、修复并用属性/穷举证明拒绝旧实现。
- `visual-proxy`：DOM/CSS 属性可机检，但像素与布局效果仍需同视口浏览器 Before/After，不能声称几何形式证明。

因此本册不把 `seeded-pbt` 或 `example-only` 计入“已形式化证明”。

## 核心状态机、缓存与协议

| ID | 不变量与边界 | 实现与机器证据 | 状态 |
| --- | --- | --- | --- |
| AG-INV-001 | NDJSON 在任意 chunk 边界保持字节序列、换行、单个尾部 CR、空白行和 flush 语义；超大行不进入 JSON 解析 | `src/host/harness-driver.ts:146`；`tests/pbt-agents-guards-wave.spec.ts:586` 的独立参考模型、错误变异与定向切分穷举 | bounded-proof（穷举域为定向短行的全部 2/3 路切分，其余为 seeded PBT） |
| AG-INV-002 | `push()` 返回时未成行字节已成为 reader 自有快照；之后修改调用方 Buffer、slice 或回调内重入都不得改变历史输入 | `tests/pbt-agents-guards-wave.spec.ts:1135-1252`；别名实现被同一属性杀死 | counterexample-fixed；修复 `945142162d1ac0169a334e348b4102660711c1fc` |
| AG-INV-003 | 成功或失败的 start 都恰好释放一次准入预约；active 会话数不超过 cap，只有最旧 idle 被逐出 | `src/host/harness-session.ts:149-164`；`tests/harness-session.spec.ts` 穷举 cap 2/3、四步 start/close 全部 162 条轨迹，另有固定 seed 串行属性 | bounded-proof + counterexample-fixed；旧实现首次提前淘汰 |
| AG-INV-004 | `liveJson(query)` 与同一时刻 `JSON.stringify({sessions: live(query)})` 逐字节相同；外部修改 `live()` 对象不能污染缓存 | `src/host/harness-session.ts:426`；`tests/harness-session.spec.ts` 的 160 步多会话/过滤查询属性与别名反例 | inductive-proof（命中要求匹配 id+单调版本完全相同）+ seeded-pbt |
| AG-INV-005 | live JSON 缓存至多 16 个查询、32 Mi 字符，dispose 释放；超限响应仍可返回但不能突破缓存预算 | `src/host/harness-session.ts` 的 `cacheLiveJson` 与 `dispose` | example-only（容量循环有静态上界，尚需行为测试） |
| AG-INV-006 | Team 成员 handle 恰好统计所有 `team.name + ' / ' + member.name` 同名项，冲突数大于 1 才回退稳定 id；斜杠和 `__proto__` 不改变语义 | `src/host/team-delegate.ts` 的 `createMemberTargetResolver`；`tests/team-context-pbt.spec.ts:291` | inductive-proof：Map 计数等于原双重循环计数；300 组属性与变异负断言 |
| AG-INV-007 | Team 名册重复 Harness id 由原数组首个匹配胜出；standalone 只含 enabled 且未被成员绑定的项 | `src/host/squad.ts:112`；`tests/team-context-pbt.spec.ts:336` 的独立逐字节 oracle | inductive-proof：Map 仅在 `!has` 时写入；300 组属性与三类变异 |
| AG-INV-008 | 一个会话同一时刻至多一个 active turn；busy/configuring/closed 状态拒绝后续 turn，cancel 只终止当前轮 | `src/host/harness-session.ts:255-398`；`tests/harness-session.spec.ts` | example-only，需并发交错 BFS |
| AG-INV-009 | 自动权限只允许唯一 allow_once/allow_always；同类型多选项必须停给人工，不得猜测 | `tests/pbt-agents-guards-wave.spec.ts:1311` | seeded-pbt |
| AG-INV-010 | 适配器 id 注册/重复注册/释放保持单有效实例，监听器异常不破坏其他监听器 | `tests/pbt-agents-guards-wave.spec.ts:416`；适配器 registration specs | seeded-pbt |
| AG-INV-011 | 持久会话最多 16 个、transcript 最多 300 条且单条 32,000 字符；超限只淘汰允许淘汰的 idle/已结算数据 | `src/host/harness-session.ts:30-35,659-673`；生命周期测试 | example-only |
| AG-INV-012 | Native Mirror 不丢字、不重字；open entry 仅在追加前缀保持时流式续写，关闭/失败不被旧续体复活 | `src/host/native-mirror.ts:1036-1219`；`tests/native-mirror*.spec.ts` | example-only，需增量事件模型 |
| AG-INV-013 | 原生 Team 选择先同步写入 session，再等待 flush；首条 prompt 读取的是已生效选择，flush 失败仍记录告警 | `src/index.ts:219-238`；官方 `dsh-agent-team/src/index.ts:99-118` 的同步点 | inductive-proof（受官方源码契约约束）；审计排除伪竞态 |
| AG-INV-014 | Discovery 只缓存成功结果，同类冷读共享在途 Promise；invalidate 后旧代结果不得回填新代 | `src/host/discovery-cache.ts:9-51`；`tests/service.spec.ts` | example-only，需代际交错 BFS |
| AG-INV-015 | 账本写入在持锁/版本守卫下原子提交；失败回滚内存版本，旧 owner 不得覆盖新 owner | `src/host/ledger.ts`、`harness-ledger.ts`；ledger specs | example-only，需双宿主锁交错模型 |

## 输入、安全与资源边界

| ID | 不变量与边界 | 实现与机器证据 | 状态 |
| --- | --- | --- | --- |
| AG-INV-016 | Harness profile draft 的字段上限、精确错误优先级、SSH/local 互斥和环境设置不接受畸形输入 | `tests/pbt-agents-guards-wave.spec.ts:1618` | seeded-pbt |
| AG-INV-017 | live query/message 仅接受白名单字段，拒绝控制字符、空任务与超 32,000 字符文本 | `tests/pbt-agents-guards-wave.spec.ts:1717` | seeded-pbt |
| AG-INV-018 | 委派目标按显式 harness、id、名称、限定名和冲突错误优先级解析，不跨同名目标猜测 | `tests/pbt-agents-guards-wave.spec.ts:1893` | seeded-pbt |
| AG-INV-019 | 模型 pin、provider 前缀和错误 HTTP 状态映射保持稳定 | `tests/pbt-agents-guards-wave.spec.ts:2002` | seeded-pbt |
| AG-INV-020 | 模型目录去重 route/level，非推理模型不泄漏 effort；默认路由选择符合固定优先级 | `tests/pbt-agents-guards-wave.spec.ts:2138` | seeded-pbt |
| AG-INV-021 | ACP 配置递归提取、认证方法和当前值只读声明值，未声明的 pin 在 RPC 前失败 | `tests/pbt-agents-guards-wave.spec.ts:2276` | seeded-pbt |
| AG-INV-022 | 描述提示词转义闭合标记并限制长度，模型回复提取不越过预期结构 | `tests/pbt-agents-guards-wave.spec.ts:2356` | seeded-pbt |
| AG-INV-023 | 插件 Config 只接受声明的布尔/volatile 字段，默认不注入 agent 公告 | `tests/pbt-agents-guards-wave.spec.ts:2450` | seeded-pbt |
| AG-INV-024 | shell 写文件与 argv/env 在真实 `/bin/sh` 下保持字节值，选项注入和非法 env key 在 mkdir/upload 前拒绝 | `tests/pbt-agents-guards-wave.spec.ts:150,244`；`harness-session-transport-pbt.spec.ts:40` | seeded-pbt + 真实 sh 证据 |
| AG-INV-025 | 设置 JSON 拒绝非 plain object、原型污染、超 64 KiB 和深度大于 16 | `tests/pbt-agents-guards-wave.spec.ts:788` | seeded-pbt |
| AG-INV-026 | Squad run 列表是非修改原数组的降序有界切片，与 newest/latest 查询一致；非法时间戳不抛 RangeError | `tests/runs-pbt.spec.ts:32,66` | seeded-pbt |
| AG-INV-027 | agents 路由拒绝代理头、非 loopback host、伪造 cookie 和跨源请求；认证失败不泄漏账本 | `tests/runs-pbt.spec.ts:80`；`routes.spec.ts` | seeded-pbt |
| AG-INV-028 | SSH 日志按真实 UTF-8 字节窗口和退出码返回；fast reply 损坏时按序回退 legacy tail 并清理 | `tests/harness-log-fetch-pbt.spec.ts:157-272` | seeded-pbt |
| AG-INV-029 | PID 复用时只有启动签名完全匹配才允许 status/kill；pid 0、非正数和非安全整数永远不发信号 | `tests/harness-ssh-process-pbt.spec.ts:234-410`；`invariants-harness-ssh.spec.ts:1177` | seeded-pbt + 真实 sh 证据 |
| AG-INV-030 | shell quote 对声明的短 metacharacter 域逐词经真实 `/bin/sh` 往返；任何 NUL 位置都在执行前拒绝 | `tests/invariants-harness-ssh.spec.ts:267-339` | bounded-proof（测试明确枚举的短词/NUL 位置域） |
| AG-INV-031 | Codex TOML 只接受受限语法，拒绝重复/原型键、超 256 KiB 和超深度；解析结果与输入键值一致 | `src/host/codex-profile.ts:7-22,347-364`；codex profile specs 与 `benchmarks/agents/scenarios.mjs` | example-only，需语法模型 |
| AG-INV-032 | HTTP body、WSS/帧、文本和进程输出上限均按真实 UTF-8 字节执行，超时/abort 清理 listener 与临时资源 | `docs/engineering-invariants.md:18-21,34-37`；协议与 transport specs | example-only，按具体模块分别核销 |

## 客户端展示与结构

| ID | 不变量与边界 | 实现与机器证据 | 状态 |
| --- | --- | --- | --- |
| AG-INV-033 | 子代理时间线保持事件顺序、24,000 字符 live 上限和 60 条展示窗口；prepend/新 attempt 不复用错误索引 | `src/client/subagent-history.ts:115-178`；`tests/subagent-history.spec.ts` | example-only，需增量 fold 参考模型 |
| AG-INV-034 | Team catalog 遍历必须防环，external/migration 行不继续深入；无关 session 更新不得改变可见快照 | `src/client/team-source.ts:131-208`；`tests/team-live-subagents.spec.tsx` | example-only，需图结构 BFS |
| AG-INV-035 | `@` mention 的 handle 认领、草稿恢复、附件拒绝与失败回滚保持一致，普通文本不被吞掉 | `src/client/agent-mention.ts`；`tests/agent-mention.spec.ts` | example-only |
| AG-INV-036 | 镜像权限只响应仍匹配的 request/option，旧异步轮询不得覆盖新权限或关闭状态 | `src/client/mirror-permission.tsx`；`tests/mirror-permission.spec.tsx` | example-only |
| AG-INV-037 | 本地化 zh/en 键集和占位符一致，ru 覆盖 zh 键集；非英语言回退英语而非中文 | `tests/locales*.spec.ts`；`pnpm i18n:check` 实际键集穷举 | bounded-proof（当前仓库键集为有限域） |
| AG-INV-038 | 冻结路由路径、聚合行 id 和共享同步副本与各自生成源完全一致 | `scripts/aggregate.mjs --check`、`sync-shared.mjs --check`、route contract specs | bounded-proof（当前仓库有限文件集合） |
| AG-INV-039 | 暗色/皮肤、grid/flex、操作行对齐等视觉不变量不能由 jsdom 或 CSS 字符串代理替代 | `tests/client-responsive.spec.tsx`、相关 CSS/DOM 测试 | visual-proxy；真实效果需浏览器证据 |

## 已处理反例与未闭合缺口

- `AG-INV-003` 的旧实现反例为 cap=2 的两次串行 start：旧实现第二次后公开 active 数量为 1，而参考模型为 2；同一属性在旧实现实际失败，修复后 26 个 session 测试通过。
- `AG-INV-002` 的零拷贝别名反例在验收时发现并退回；最终入队尾段使用 `Buffer.from` 保有快照，500 组 post-push mutation 属性与别名 mutant 均有实际证据。
- Team 名册 2,000 成员场景在五轮 ABBA 中实测墙钟中位数 46.18x；即使把 handle/Map 预建成本置零，格式化下界仍低于 100x。该不可达证据保留在 `after.json`，不把随机 PBT 或理论复杂度写成 100x。
- 所有 `seeded-pbt`、`example-only` 与 `visual-proxy` 项仍是形式化目标的明确剩余工作；本册存在这些状态时就不得声称“所有隐式不变量已经证明”。

## 源文件覆盖图

- `src/protocol.ts`、`src/core/*`、host 的 `agent-tools`/`delegation`/`describe`/`model-*`/`discovery-*`/`service`/`squad`/`team-delegate` 映射到 AG-INV-006/007/014/016-023/026。
- host 的 `harness-*`、`routes`、`run-gateway`、`remote-harness`、`native-*`、`home` 与根 `index.ts` 映射到 AG-INV-001-005/008-015/024-032。
- client 的 `agent-mention`、`harness-*`、`mirror-*`、`model-*`、`native-mirror`、`session-*`、`subagent-history`、`team-*` 映射到 AG-INV-033-036。
- 其余 `Agents*`、`Forms`、`MemberCard`、`RunHistory`、`SessionRow`、`Squad*`、`icons`、`panel`、`pet-portraits`、CSS Modules 与 `css-modules.d.ts` 属于 AG-INV-037-039 的结构、i18n 和视觉边界；纯声明文件没有独立运行时不变量。
- 四个适配器的 `adapter.ts`/`contract.ts`/`index.ts` 映射到 AG-INV-010/016/024；argv 与一次性 interpret 的差分测试仍不能替代供应商协议模型。

核销时优先把并发和状态机项转为有界 BFS，再为解析/安全项写独立有限域 oracle；任何反例都必须带 seed、输入和事件顺序进入 `bug-fix-matrix.md`。
