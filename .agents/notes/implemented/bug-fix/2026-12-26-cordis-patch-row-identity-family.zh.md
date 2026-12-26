# Agent Note: Cordis 补丁层与行身份静默漂移缺陷家族

Status: implemented

## Problem

在 `dsh-web` 多个版本中，同一类 Cordis loader 事故在不同包与表象下反复出现：官方「插件」侧栏入口与页面无任何报错地消失（#1794）；聚合把行包名改成真实包但保留行 `id`，用户丢失 GitHub 仓库过滤、assignee 路由与 `disabled: true` 开关，看板却报告零 issue（#1901）；官方 `updateBundle` 先删后装重排 `dsh.profile.bundles` 并改变 bundle 默认开关（#1905）；更新期孤立覆盖清理删掉了存活 group 子行的覆盖（#2091），或在桌面端更新中途删掉 `ui-schedule` 与 `web-ui-remote-web-ui` 覆盖，导致快速隧道不再启动、已配对手机被切断（0.4.7 桌面事故）。这些事故在启动退出码 0 或运行中的界面上都显得正常，直到依赖的行为静默失效才暴露。

上游 alma 研究过同类模式，用编号 `postmortem/NNN-slug.md` 库（正文 `PM-NNN`，570+ 篇）加 LLM 复盘 CI 门禁应对。该库累积了 16 个重复编号（PM-011 有三份）、README 只链 26 篇却声称 346 篇，以及只看 `git show --stat` 前 2000 字符且失败放行的 `scripts/postmortem-check.ts` 门禁。dsh-web 已有按生命周期与类别编码路径、带 Owning Note 规则的 Agent Note 树（见 [Agent Notes](../../README.md)），再建平行编号复盘库只会多一个会漂移的索引，不会多一条防线。真正需要的是一篇长期归属文档，集中记录这个复发家族本身、结构根因、禁止模式、已落地的机器防线以及暴露问题的运行时信号。

## Decision

本篇是家族「**Cordis 补丁层与行身份静默漂移**」（Family name: **Cordis patch-layer and row-identity silent drift**）的唯一 Owning Note。跨包稳定规则归属 [docs/engineering-invariants.md](../../../../docs/engineering-invariants.md)（第 3 节），根 [AGENTS.md](../../../../AGENTS.md) 只保留一行指向这些规则的链接。仓库绝不新增编号复盘目录（`postmortem/`、`postmortems/`、`PM-NNN` 文件），绝不维护复盘计数索引，也绝不用 LLM 或 diff-stat 复盘脚本做 PR 门禁。

复发时原地更新本篇。当本家族任一事故复发或发现新的成员机制时，修复 PR 必须同 PR 更新本文件（及对应 `.zh.md`、`.i18n.yaml` 三件套），按需修订 `Structural root cause`、`Forbidden patterns`、`Machine defenses` 或 `Runtime signals`，保持 `Alternatives considered` 与 `Consequences` 反映当前事实，并同 PR 落地或扩充确定性回归测试，或带负断言的 `shared/testing/pbt.ts` 属性测试。复发绝不新建编号复盘文件，也不新建重复家族总结的姊妹 bug-fix note。本篇只拥有家族级不变量与复发更新规则；它不改写所链接机制 Owning Note 的决策，按 [implemented/AGENTS.md](../AGENTS.md) 采用交叉链接而非合并吞并，使每个机制保留自己的取舍理由与取代历史。

建本篇前的 active 树取代检查找到了四篇机制 note 与一篇架构 note，它们各自拥有部分防线决策但不拥有跨事故家族：孤立覆盖清理归 [Prune orphan row overrides on the plugin-manager update path](2026-10-17-plugin-manager-orphan-row-override-pruning.md)，陈旧 profile 行名修复归 [Profile rows follow the package that now carries their entry id](2026-10-19-profile-row-name-repair.md)，官方 `updateBundle` 守卫归 [Single official updateBundle plus bundle-index and enablement guards](2026-10-18-plugin-manager-official-update-bundle.md)，应用自有更新失败判定归 [App-owned profile update path](2026-09-26-plugin-manager-app-owned-update-path.md)，聚合行挂真实包名归 [Aggregate family rows mount real packages](../architecture/2026-10-18-aggregate-family-rows-mount-real-packages.md)。这些 note 继续作为各自具体决策的权威；部分重叠保持交叉链接，不做取代。

## Structural root cause

Cordis 补丁组合与 loader 挂载把行身份与层级顺序当作全局、位置相关的事实，而其中多条失败路径在设计上只打日志或完全静默：

- 扁平全局 `id` 索引与后写覆盖：宿主 `@deepseek-ai/dsh-app-boot` 的 include 补丁算法（`applyPatches` 内部 `mount`）把所有 entry（包括 `group` 子项）登记进同一个按 `id` 键控的扁平 `entries` Map（`entries.set(options.id, options)`），loader 的 `EntryTree` 也通过 `create` 复用 `tree.store[id]` 更新已有 entry。第二个同 `id` 的行会覆盖或改指第一个行而不抛错，且覆盖补丁通过同一个扁平 `entries.get(id)` 查找目标。
- `name` 同时是导入说明符与 include 补丁匹配键：`dsh-client-modules` 只在行 `name` 等于包说明符时挂载该行的浏览器半区；`applyPatches` 拒绝 `name` 与 `target.name` 不同的非 insert 补丁（`if (name && name !== target.name) return warn("patch: name mismatch for %C (expected %C, got %C), skipping", ...)`），整行跳过包括 `config` 与 `disabled`。因此 bundle 改行包名而保留 `id` 时，所有仍记旧 `name` 的 profile 行立即失效。
- 补丁数组顺序就是运行时挂载与覆盖顺序：`dsh.profile.bundles` 是 bundle 补丁层的有序栈，先删后装重追加会改变冲突谁赢、哪套默认生效。官方 `updateBundle` 还把失败折叠进 resolve 返回值（`application: 'failed'` 或 `'cancelled'`，附 `error.code` / `error.diagnostic`）而不 reject，只看 Promise 是否 resolve 的调用方会在误判的 profile 状态上继续推进。
- YAML `config` 一词两义：`group: true` entry 的 `config` 是真正的子 loader entry 列表（可递归嵌套）；普通 entry 的 `config` 是任意业务数据，里面的对象完全可以合法带有 `id` 键。漏看 `group` 嵌套的扁平 YAML 扫描会把存活的 group 成员覆盖当孤儿删掉；遍历所有 `config` 列表的天真遍历器又会把数据项错认成 entry。
- 维护代码把局部快照当成 ground truth：`--dump-config` 不挂载直接组合，只反映先删后装窗口中的某一个瞬间，还可能被输出捕获上限截断。把「快照里缺席」当成「已退役」证据，清理代码就会删掉磁盘上仍存在或更新完成后会恢复的行的覆盖。

## Forbidden patterns

- 绝不声明与官方 bundle 行 id（`@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`）或家族其它行重叠的独立行 `id`；绝不让独立行 `name` 写成聚合子路径（`@linxin666/dsh-web-all/<family>`）而不是真正拥有浏览器入口的包名。
- 绝不在不考虑携带旧 `name:` 的 profile 行的情况下改已有 bundle 行 `id` 的 `name`，或依赖 `web-ui-*` `familyIds` 重映射后以为旧名行仍生效；绝不为躲开 id 冲突手改生成的聚合 `cordis.patch.yml` 或改掉 `namespaceId` / `familyIds:` 派生的聚合行 id。
- 绝不把 `dsh.profile.bundles` 当无序集合；绝不在缺 `restoreBundleIndex` 或不检查原生管理器 resolve 的 `application` 判定（`nativeManagerFailure`）时调用官方 `updateBundle`；绝不在官方安装器通道或 CLI 之外另建第二个 profile 写入器。
- 绝不用匹配缩进 `id:` 行的无界文本或正则扫描解析 entry id；绝不进入非 group 行的 `config` 收集 id；绝不把 `group: "true"`（字符串）当 group 标志；也绝不只读顶层 `id:` 行而漏掉 `group: true` 的子 entry。
- 绝不只凭一次组合结果、空集合、被截断（`trimmed`）的 `--dump-config` 捕获，或在任一已列 bundle 声明不可读时清理/改写 profile 覆盖；绝把带 `config`、`insert`、额外键或非布尔 `disabled` 的行归类为本管理器拥有的覆盖。
- 修复时绝不把用户行重建为新的 `{ id, name, disabled }` 字面量（那会丢掉 `config:`、用户自定义键或注释）；绝不给没有可读 bundle 声明的 `id` 猜测 `name`；绝不新增编号复盘库、复盘索引 README 或失败放行的复盘 CI 脚本。

## Machine defenses

- 行 id 与包名契约：[packages/AGENTS.md](../../../../packages/AGENTS.md) 与 [packages/dsh-plugin-manager/AGENTS.md](../../../../packages/dsh-plugin-manager/AGENTS.md) 钉住行 id 唯一且 `name` 等于包名；`packages/dsh-plugin-manager/tests/bundle-row-id.spec.ts` 对照 `OFFICIAL_ROW_IDS` 与全部家族 `cordis.patch.yml` 声明 id 固定本包独立行 id；`scripts/aggregate.mjs` 派生 `web-ui-*` 聚合行 id、fail-closed 校验 `familyIds:`（必须把真实存在的子 insert 行映射到匹配的 `web-ui-*` id 且无重复），`pnpm aggregate:check` 对漂移报错。
- 使用与清理前先修齐行名：`src/host/rows.ts` 与 `src/host/gateway.ts` 的 `repairStaleRowNames` 和 `liveEntryNames` 只按已安装 bundle 的 `insertRowsOf` 映射（可证明声明该 `id`）改写 bare 行的 `name`，不碰无法证明的 `id` 与无 `name` 行，幂等且干净时不写盘。启动路径在启动稳定后运行 `repairProfileRowNames`（`src/index.ts`），`pruneOrphanOverrides` 在计算孤儿前先修齐行名。
- 两侧权威的 group 感知 id 收集：`src/host/rows.ts` 的 `isGroupEntry`、`collectGroupEntryIds` 与 `declaredRowIds` 只递归 `insert` 序列和 `group: true` 的 `config` 列表；`src/host/gateway.ts` 的 `composedEntryIdsOf` 与 `collectDumpGroupChildIds` 结合第 0 列 `- id:` 行与跨全部解析文档的 group 子项收集，在零 id 时返回 `undefined`（无权威）而不是空集。
- 存活下限并集与 bundle 解析 fail-closed：`liveOverrideIds` 把组合 id 与每个 `dsh.profile.bundles` 层的 `declaredRowIds` 取并集，manifest、任一 bundle 目录或任一 bundle patch 不可读/不可解析时返回 `undefined`（不写盘）。`bundleLayerDir` 把仍在 `dependencies` 中但 profile 本地副本缺失的包视为未知（防更新中途替换窗口误删），对 CLI 创建的 profile 中由安装提供的 bundle 通过 `hostBundleDir`（realpath 追踪符号链接、向上最多 16 层祖先）解析。
- 窄写入形状与原子落盘：`overrideRowId` 只认领非 `insert` 的 bare map，且键集合为 `{ id, name, disabled }` 子集、`id` 为字符串、`disabled` 为布尔；`pruneOrphanRowOverrides` 只删这些行，把行首注释移到下一行（或文档注释），无删除时原样返回输入文本。各更新路径（`runInner` 迁移、`runNativeUpdate`、网关任务校验）在 `verify.trimmed` / `boot.trimmed` 或 `pruneOrphanOverrides` 返回 `undefined` 时跳过清理；写盘统一走 `writePatchAtomic`（`.bak-plugin-manager` 备份、唯一 `0o600` 临时文件、原子 rename）。`restoreBundleIndex` 恢复原 `dsh.profile.bundles` 位置，`nativeManagerFailure` 拒绝被折叠的官方失败（`2026-10-18-plugin-manager-official-update-bundle.md`）。
- 带负断言的家族属性测试：`packages/dsh-plugin-manager/tests/cordis-patch-family-pbt.spec.ts` 用 `shared/testing/pbt.ts` 固定 seed 对照独立数据模型预言机检验 `declaredRowIds`、`composedEntryIdsOf`、`pruneOrphanRowOverrides` 与 `repairStaleRowNames`，并在每条属性测试中对两个具体错误变异体断言预言机不匹配。

## Runtime signals

- 宿主 `applyPatches` 经宿主 logger 发出的补丁警告（`--dump-config` 时由 `renderConfigDump` 加 `dsh: [<层 label>] ...` 前缀）：`patch: entry "<id>" not found`（bare 覆盖或 insert 目标 `id` 不在组合 entry 中）、`patch: name mismatch for "<id>" (expected "<live>", got "<profile>"), skipping`（profile 行被整行跳过，配置与启停失效）、`patch insert: entry "<id>" not found`、`patch insert: entry "<id>" is not a group`、`cannot place entry "<id>": group "<group>" not found`。进程退出码仍为 0，组合照常继续。
- 重复行 id 覆盖：loader 与宿主均不打印错误行；可观察症状是侧栏面板入口消失（如 #1794 的侧栏「插件」入口与官方插件页）、设置卡片缺失，或官方行被同 `id` 的家族行顶替（Loader 清单 / `pluginManager` 列表接口与 `--dump-config` 输出对重复 `id` 只剩一条 entry）。
- 插件管理器宿主控制台行：修复陈旧行名时输出 `[plugin-manager] 已修复 profile 中失效的行名：<id>（<from> → <to>）、...`（启动稳定后与更新清理前均可能输出）；修复抛错时输出 `[plugin-manager] profile 行名修复失败：<message>`。清理外的启动期行名修复写失败只跳过当次修复并以 `console.error` / `console.warn` 报告，不改写其它行。
- 更新任务与补丁文件信号：孤立覆盖清理写回失败会把 `GatewayJob.phase` 置为 `'error'`，`job.error` 以 `plugin-manager: 失效行覆盖清理写回失败：` 开头并写明补丁路径与 `<patchPath>.bak-plugin-manager`；一次真实发生的清理或修复会在 profile 的 `cordis.patch.yml` 旁创建/更新 `cordis.patch.yml.bak-plugin-manager`，干净或不可证明的 profile 不产生备份也不产生任务错误。`GatewayJob.conflicts` 记录更新后显著的层变化（`id`、`from`、`to`），供宿主网关侧 diff 核查。
- 更新或改 profile 后的行为告警：已配置的提供方列表（如看板 GitHub `repos` 或 `assignee`）尽管 `cordis.patch.yml` 有行却回落为空/默认；用户停用的家族在启动后重新启用；改写 `autoTunnel` 的更新后快速隧道不再启动；浏览器半区 UI 消失而宿主半区路由仍应答（`name` 不等于包说明符）。

## Testing

`packages/dsh-plugin-manager/tests/cordis-patch-family-pbt.spec.ts` 用 `shared/testing/pbt.ts` 固定 seed 对四条家族不变量做属性测试：`declaredRowIds` 与独立 group 感知预言机完全一致且不重复；`composedEntryIdsOf` 在注释分隔的多层块与 CRLF/LF 行尾下匹配 group 感知提取结果，空 dump 返回 `undefined`；孤立覆盖清理只移除「组合与 bundle 下限并集」之外的 manager 形状覆盖，其余行用 `toEqual` 逐值保留，全覆盖 profile 逐字节不变且二次运行幂等；行名修复只原地改可证明的具名 bare 行 `name` 且幂等。每条属性测试末尾用两个具体变异断言（经 `oracleMatches` 断言 `toBe(false)`）覆盖：遍历全部 `config` 与浅层 group 读取、宽松缩进正则与仅顶层 dump 读取、仅凭 dump 清理与仅按 `id` 清理、猜测 `name` 与丢弃 `config` 的行重建。

既有确定性防线由以下测试固定：`packages/dsh-plugin-manager/tests/rows.spec.ts`（覆盖形状权属、注释保留、group 与数据 `id` 区分、行名修复）、`packages/dsh-plugin-manager/tests/gateway.spec.ts`（`composedEntryIdsOf` 真实 dump 形状、引号、group 与空权威）、`packages/dsh-plugin-manager/tests/gateway-jobs.spec.ts`（更新中途 bundle 替换下限、缺失依赖目录、备份、写失败与 #2091 嵌套 group 回归）、`packages/dsh-plugin-manager/tests/bundle-row-id.spec.ts`（#1794 官方行 id 名册与包名相等）、`scripts/aggregate.test.mjs`（`familyIds`、`web-ui-*` 命名空间与 manifest 校验）。

## Alternatives considered

仿照 alma 的编号 `postmortem/` 库（`postmortem/NNN-slug.md`、正文 `PM-NNN` 加 README 索引）被否决。alma 自身的证据已经展示了其失效方式：16 个重复编号、三份 PM-011、声称 346 篇却只链 26 篇的索引，以及只增不收敛的事故叙述。编号事故优化的是时间顺序，而时间顺序 git 已经提供；`.agents/notes/README.md` 明确禁止维护中央索引，并按决策与机制指定归属。家族 Owning Note 把每次复发收敛进当前的禁止模式与机器防线，而不是把知识打散到各个事故编号里。

类似 alma `scripts/postmortem-check.ts` 的自动复盘 CI 门禁（只读 `git show --stat` 前 2000 字符、失败默认放行）被否决。只看 stat 的检查无法判断根因、禁止模式或测试是否真的改变，失败放行又让门禁流于形式，白白增加 CI 耗时与虚假信心。dsh-web 用 `scripts/test-standards.mjs`、`pnpm test` 与 `pnpm docs:check` 机械执行测试纪律与格式，把复发治理留在 Owning Note 评审契约中。

把所链接的机制 note 合并进本篇并删除它们被否决。那些 note 记录了具体取舍（例如为什么只在更新路径清理孤儿、为什么永不清理带 `config` 的行即便其 id 已死、为什么需要 `familyIds:`），按 `implemented/AGENTS.md` 部分取代必须保留两篇交叉链接。删掉或改写它们会丢失机制边界并破坏来自 `AGENTS.md`、包指令与源码注释的入链，而本篇并不需要靠重复机制决策正文来增加价值。

只靠 loader 警告日志，或修改上游 loader 让它遇错中止启动、自动改 profile patch，均被否决。本仓库严禁修改 DSH 源码 checkout；而且实践已证明用户直到配置或面板静默失效才发现启动警告日志（#1901、#1794）。让 loader 遇陈旧 profile 行直接启动失败会把可自愈的 profile 漂移变成启动瘫痪，而 loader 内部清理器既不知道 bundle 层下限，也无权判断用户写入归属。

## Consequences

维护者与 agent 为这一家族只有一个稳定入口：对 `cordis.patch.yml`、行 `id` / `name` 声明或插件管理器补丁写入器做 Pre-edit Review 时，会同时命中本篇与所链接的机制 note。复发把测试与防线收敛进同一三件套和 `cordis-patch-family-pbt.spec.ts`，而不是累积编号事故档案，仓库体积与索引漂移都有界。

由于本篇刻意交叉链接而不取代机制决策，改动某个具体机制（例如按 `2026-10-17-plugin-manager-orphan-row-override-pruning.md` 的已知局限把孤儿清理移到启动后路径）仍需同 PR 更新该机制自己的 Owning Note 与 README 事实；若家族防线清单或运行时信号随之变化，再同步更新本篇。家族 PBT 在纯函数层钉住行为；完整 loader 组合与真实 GUI 面板行为继续依赖包网关测试、`aggregate:check`、挂载冒烟检查与真机 GUI 验证，不由 PBT 单独包揽声称。
