# Agent Note: 含不可协商原则、复用地图与永远不做边界的提案骨架

Status: proposed

## Problem

`proposed/` 下的 Agent Note 目前遵循一份只规定章节名与顺序的标题骨架，评审所需的实质内容由作者习惯决定。在挂载进官方 Web 宿主的 Cordis 插件 monorepo 里，这个缺口表现为可预测的失败模式：提案只写「加一个设置页」而不在 `plugins.bundle.config` 与家族槽位之间做选择；只写「远端同步」而不指明哪个 Cordis 服务拥有真值；把工具白名单称作沙箱；把「测试通过」当作完成标准，而实施者在用户正在运行的 `dsh web` 数据目录上做验证。由此产生的不是文案缺陷，而是 `kind`/`scope` 错误的槽位注册、缺少 `auth` 威胁模型的路由，以及与用户账本锁冲突的探针（见 [shared DSH_HOME probe isolation](../../implemented/process/2026-10-02-shared-dsh-home-probe-isolation.md)）。

alma 的 team-workspace 设计草案展示了一种密度更高的提案写法：一句话原则、明确的来源与草案状态、写明自身边界防不住什么的不可协商原则（「能力边界是白名单不是沙箱」）、三列复用地图（概念 / 现有件 / 差距）加一段新造结论、绑定隔离环境可观察行为与禁泄漏数据的 P0 验收，以及把「永远不做」与「先不做」分开的明确非目标清单。能迁移到 dsh-web 的只有这种结构纪律：alma 的名词（`alma://` URI、组织者/成员机器、Go/SQLite 线程）属于另一套运行时，不能变成 dsh-web 模板的要求。

**Source and status:** 来源为 alma（MIT，HEAD `4282635e`，版本 `0.4.3076`）的 `docs/team-workspace-design.md:3-12,14-42,274-303`，研读记录见 `~/.agents/knowledge/alma.md` §10（第 104-108 行）及其 P2 优先级表（第 154 行）；dsh-web 看板卡片 `1596f5e6-9c3a-446e-b617-8c922196e90f`。上游状态：所引章节为设计草案、未实现。本地状态：草案提案，尚未作为 dsh-web 治理规则落地。

取代检查（按 [Agent Notes AGENTS.md](../../AGENTS.md) 要求执行）：检索了 `.agents/notes/proposed/`、`.agents/notes/implemented/` 与 `docs/` 中关于提案骨架、不可协商原则、复用地图与永远不做边界的记录。没有活跃 note 拥有「提案章节实质内容」这一决策，因此本 note 不完全取代任何记录。它与 [shared DSH_HOME probe isolation](../../implemented/process/2026-10-02-shared-dsh-home-probe-isolation.md) 交叉链接并复用其规则（隔离探针机制仍由该 note 拥有），并链接 [architecture.md](../../../../docs/architecture.md)、[packages/AGENTS.md](../../../../packages/AGENTS.md) 与 [engineering-invariants.md](../../../../docs/engineering-invariants.md) 作为运行时、槽位与安全事实的现行归属，而不把它们重述为新规则。

## Proposal

**One-sentence principle:** 一份 proposed Agent Note 只有写清自己永不破坏的不变量、把每项声称的能力映射到具体 Cordis 服务与官方槽位并标明差距、把永久性「永远不做」边界与暂缓工作分开，并把 P0 定义为在隔离 `DSH_HOME` 下可观察且指定 canary 数据绝不泄漏的行为，才值得进入实现。

在保持 [.agents/notes/README.md](../../README.md) 所有结构规则不变的前提下，为 `proposed/` note 采用以下契约：

- **头部框架保持规范。** 前三行仍是 `# Agent Note: <title>`、空行、`Status: proposed`；不在它们之间插入语言切换行或元数据段落，正文仍从 `## Problem` 开始。必选的规范顺序保持 `## Problem`、`## Proposal`、`## Context & Efficiency Impact`、定制章节、`## Alternatives considered`、`## Acceptance criteria`、`## Risks`。
- **原则与来源写进既有必选章节。** `## Problem` 以一段 `**Source and status:**` 收尾，写明先行来源（commit 与路径，或卡片 id/链接）、上游成熟度与本地提案成熟度（`draft / unimplemented`）。`## Proposal` 以一段 `**One-sentence principle:**` 开篇，用一句可检验的行为论断陈述原则，而不是罗列功能清单。
- **三个规范定制章节占据定制槽位。** 紧跟 `## Context & Efficiency Impact` 之后、`## Alternatives considered` 之前，按顺序放置 `## Non-negotiable principles`、`## Reuse map`、`## Never do`。其他技术定制章节（拓扑、传输 schema、状态机）可在同一槽位内跟随后续排列。
- **复用地图采用三列表格。** 表头严格为 `| Concept | Existing piece | Gap |`。每行写一项影响决策的能力；`Existing piece` 点名具体的 Cordis 服务/方法、带声明包与 `kind`/`scope`/键规则的官方槽位，或仓内归属文件；`Gap` 写明具体缺失的行为或接线差异，而不是空泛的「无」或「待实现」。
- **适用范围与不追溯改写。** 对新增或修改插件运行时行为、官方/家族槽位、宿主 HTTP 或 WebSocket 路由、设置 schema、远端/团队同步、多智能体编排或跨边界数据流的新建 `proposed/` note 强制适用。确实不适用于某纯流程提案的章节，用一行 `None (reason)` 写明原因，绝不编造内容——与 `Alternatives considered` 的「只记录真实备选，绝不编造」同一原则。既有旧 `proposed/` note 不做机械重写；仅当其 `## Proposal` 范围发生实质修订时采用这些章节。
- **生命周期迁移只做归并，不冻结提案脚手架。** 从 `proposed/` 迁入 `implemented/` 时遵循既有迁移规则：`## Proposal` 改写为现在时的 `## Decision`，仍然成立的不可协商原则与「永远不做」负面保证并入 `## Decision`，解释取舍的复用结果并入 `## Decision` 或 `## Consequences`，已验证的 P0 结果与剩余风险并入 `## Consequences`。`implemented/` 中不保留 `## Non-negotiable principles`、`## Reuse map`、`## Never do`、`## Acceptance criteria` 这些规格腔标题。

模板提纲（`.zh.md` 同样使用英文规范标题，与现行三件套惯例一致）：

```markdown
# Agent Note: <title>

Status: proposed

## Problem

<motivation without the solution>

**Source and status:** <prior art commit/path or card id; upstream and local draft/unimplemented status>

## Proposal

**One-sentence principle:** <one testable sentence>

<proposal body>

## Context & Efficiency Impact

<token footprint, schema overhead, and context budget>

## Non-negotiable principles

1. **<principle>** — <rule>. Boundary / threat model: <adversary or failure assumed; what it cannot stop>.

## Reuse map

| Concept | Existing piece | Gap |
| --- | --- | --- |
| <capability> | <Cordis service/method or official slot with kind/scope/key and source> | <specific gap or wiring delta> |

## Never do

- <permanent negative boundary, never deferred scope>

## Alternatives considered

<one paragraph per genuine alternative and why it lost>

## Acceptance criteria

<P0 isolated DSH_HOME observable results plus forbidden-data canary assertions>

## Risks

<what could go wrong and what this decision knowingly gives up>
```

## Context & Efficiency Impact

- **运行时 Token 开销为零。** 本提案只改 Markdown 治理契约：模板规则本身不新增任何 `Config` schema 字段、工具 `parameters` JSON schema、`ctx.systemPrompt.section` 文本、`ctx.locale` 键或浏览器 bundle 字节。
- **评审期上下文预算由行数与条数上限约束。** 阅读一份符合契约的提案在评审时一次性消耗约 2k–4k token，换取不必在槽位契约与各包 `AGENTS.md` 之间反复翻源码。作者目标控制在 3–7 条不可协商原则、5–12 行覆盖决策点的复用地图（不罗列每个小工具函数）以及 3–8 条「永远不做」。单元格引用 `file:line` 与官方槽位契约，不粘贴 SDK 类型声明，既压缩篇幅又避免复制的签名过期。
- **不增加 CI 机械门禁开销。** 本提案不向 `pnpm test`、`pnpm typecheck` 或任何 CI lane 添加脚本，冷启动与锁文件/构建预算均不受影响。未来若要加确定性检查，也只做 `scripts/` 下轻量的文本/sidecar 校验，遵循 [.agents/notes/README.md](../../README.md) 的演进闭环。

## Non-negotiable principles

1. **机器校验的头部与状态行永不夹带散文元数据。** `Status:` 在第 3 行严格为 `Status: proposed`；日期、`(draft)` 括号补充、来源引用与语言切换链接一律不放入。Boundary / threat model: 防止生命周期工具与评审扫描遇到状态/目录不一致或畸形头部；但它不证明提案在技术上正确、可行或尚未实现。
2. **白名单是允许调用的集合，永远不是沙箱。** 工具、MCP、技能或 Cordis `inject` 白名单只能表述为允许调用的集合，绝不能表述为文件系统、进程或网络隔离。Boundary / threat model: 假设存在混淆代理或被提示词注入的模型在允许集合内选择参数与工具——例如获准使用的 shell 或 `ctx.subprocess` 路径访问预期工作区之外的文件。写明威胁模型只是让评审看清残余风险；这条文档规则本身并不在运行时给代码提供沙箱。
3. **复用条目必须点名真实的 Cordis 契约与真实的官方槽位 kind。** 每条运行时复用行必须点名确切的服务面（`ctx.webServer.register`、`ctx.configForms.get(entryId)`、`ctx.slots.inject`/`register`、`ctx.tools`、`ctx.systemPrompt.section`、`sessions`、`workspaces`、`sessionProjections`），或点名官方槽位及其声明包、`kind`（`list` / `keyed` / `hoc` / `single`）、`scope`（`root` / `session`）与键/id 规则。由家族插件拥有的槽位（`dsh-web-settings` 的 `web-ui.extension`、`web-ui.plugin.item`）必须标注为家族槽位，绝不冒充官方宿主槽位。Boundary / threat model: 防范 UI 静默消失——`tool.call.toolview` 的 key 写错就不会渲染（`@deepseek-ai/dsh-client-ui-tool` 的 `src/client/contract/slots.ts:18-23`），`list` 槽漏传 `id` 或在非 `key` 槽传 `key` 会注册错位，脱离 `ctx.slots.inject` 的一次性 `ctx.slots.register` 可能错过席位重声明。它不能替代「席位确实渲染出来」的浏览器验证。
4. **P0 隔离指隔离 `DSH_HOME`，而不是换一个端口。** 探针使用 scratch home（`/tmp/dsh-verify-<topic>` 或 `mktemp -d` 根目录）、空闲或 OS 分配的 `--port`、写当前目录的帮助脚本使用一次性工作目录、记录探针 PID 并在本会话内回收——绝不触碰用户正在运行的 `dsh web`。Boundary / threat model: 防御跨进程状态与锁冲突（任务看板 `ledger-v2.lock` 单写入者拒载、会话/设置/皮肤被覆盖、解压帮助脚本覆盖仓库 `package.json`），见 [shared DSH_HOME probe isolation](../../implemented/process/2026-10-02-shared-dsh-home-probe-isolation.md)。它保护本机状态与进程免受误操作探针伤害，防不住已经以同一 OS 用户身份运行的恶意进程。
5. **P0 必须带正对照的负向 canary 泄漏断言。** 每个跨越数据或信任边界的提案都要在非公开位置植入唯一 canary 字符串，先证明每个 canary 在源头确实存在、每次扫描读到了非空输入，再证明在所有枚举出的外泄面中出现次数为零。Boundary / threat model: 捕获过宽的 JSONL/SQL 投影、快照缓存串数据、乐观状态合并把未提交草稿带出、详细错误序列化回显 token，以及遥测/日志记录私有路径。Canary 扫描证明的是对已测取值与已枚举面的不泄漏，不是对未枚举侧信道的数学无干扰证明。
6. **「永远不做」是永久负向范围，绝不是停车场。** `## Never do` 只放由不变量或信任边界支撑的禁令；可暂缓的功能放进开放问题或推进步骤，带取舍的被否方案放进 `## Alternatives considered`。Boundary / threat model: 防止后续增量 PR 或子代理 brief 悄悄把「以后再说」变成单向的信任边界变更（例如主机到成员机的反向 RPC）。它不妨碍维护者通过一篇带交叉链接的新 superseding Agent Note 显式重审边界——被禁止的是无声漂移。

## Reuse map

下表既映射本提案自身的治理机制，也固定了未来提案在触及这些能力类别时复用地图必须引用的具体 Cordis 服务与官方槽位锚点（所有槽位 `kind`/`scope` 均已对照 `node_modules` 中钉扎的 `@deepseek-ai/*` SDK 核实）。

| Concept | Existing piece | Gap |
| --- | --- | --- |
| 提案骨架与三件套格式 | [.agents/notes/README.md](../../README.md)（`Body skeletons`、`Bilingual counterparts`）；三件套范例 `.agents/notes/implemented/architecture/2026-12-21-ssh-incremental-session-projector.{md,zh.md,i18n.yaml}`；[scripts/verify-docs.mjs](../../../../scripts/verify-docs.mjs) 中可复用的 `signature`/`sigEqual`（`scripts/verify-docs.mjs:92-117`） | `verify-docs.mjs` 只检查 `packages/*` README 三件套与链接（`scripts/verify-docs.mjs:137-234`），不检查 `.agents/notes/**`；`guard-agent-notes`（[.github/workflows/agent-notes-guard.yml](../../../../.github/workflows/agent-notes-guard.yml)）只校验 PR 作者权限。现行 `proposed/` 骨架没有原则、复用地图、永远不做与 canary P0 章节，因此本 note 补上这份文本契约，不新增脚本门禁。 |
| 隔离 P0 宿主与 profile 验证 | [scripts/e2e-mount.sh](../../../../scripts/e2e-mount.sh)（`pnpm test:mount`：`mktemp -d` scratch 根目录，`scripts/e2e-mount.sh:70-86` 拒绝真实 home 的 `DSH_HOME_BASE`，`scripts/e2e-mount.sh:200` 启动 `dsh web --port "$PORT"`）；[dsh-web-web-qa](../../../../.agents/skills/dsh-web-web-qa/SKILL.md)（scratch `DSH_HOME` 规则）；[shared DSH_HOME probe isolation](../../implemented/process/2026-10-02-shared-dsh-home-probe-isolation.md) | `e2e-mount.sh` 打包挂载整个聚合包并断言挂载 DOM 标记，既不跑聚焦的单插件探针 profile，也不跑提案专属的 canary 泄漏矩阵。复用它的 scratch-home 守卫模式与真实 `dsh web` 启动方式，在其上补提案专属的路由/槽位/canary 断言与显式 PID 回收，而不是另写一套探针运行器。 |
| 设置 schema 与设置卡 UI | Host `Config` `.volatile()` 字段与 `ctx.settings`（`packages/dsh-web-settings/src/index.ts:145`）；来自 `@deepseek-ai/dsh-client-ui-settings` 的官方 Cordis `ctx.configForms`（`get(entryId)` 返回 `ConfigForm`，其 `set`/`unset`/`mutate` 返回 `Promise<boolean>`，见 `src/client/config-form.ts`）；官方槽位 `plugins.bundle.config`（`kind: 'keyed'`，`scope: 'root'`，`key` = bundle 包名；`@deepseek-ai/dsh-client-ui-plugin-manager` 的 `src/client/slot-contract.ts:333`）与 `plugins.row.config`（`keyed`/`root`，`key` = `<package>#<row id>`）；家族槽位 `web-ui.extension`、`web-ui.plugin.item` 与 `shared/client/settings/plugin-card-seat.ts:63` 的 `installPluginCard` | 提案写「加一个设置卡」却不在官方 bundle 配置与家族卡之间选型、忽略 `configForms` 返回 `false` 的写失败、或用「槽位是否已声明」猜测席位可用性，而不是检查 `webUiSettings` Cordis 服务是否存在（[docs/plugins.md](../../../../docs/plugins.md) `plugins.md:160`）。复用地图行必须写明席位选择、`webUiSettings` 服务探测、独立安装回退，且绝不用已删除的 `settings.plugin.item`（[docs/architecture.md](../../../../docs/architecture.md) `architecture.md:88`）。 |
| 宿主 HTTP 与 WebSocket 入口 | Cordis `ctx.webServer.register(route)` 与 `ctx.webServer.registerUpgrade(...)`，包在 `ctx.effect` disposer 内（`packages/dsh-task-board/src/index.ts:421`、`packages/dsh-browser-view/src/index.ts:99-101`）；宿主默认 `WebRoute.auth: 'authenticated'`，自管围栏显式 `auth: 'anonymous'`（[packages/AGENTS.md](../../../../packages/AGENTS.md) `packages/AGENTS.md:125-128`）；共享围栏 `shared/host/loopback.ts`、`shared/host/pair-access.ts`、`shared/host/connection-trust.ts` | 提案列出 URL 路径却不写 `auth` 模式、代理头/`Origin` 校验、UTF-8 字节上限或 disposer 归属（[docs/engineering-invariants.md](../../../../docs/engineering-invariants.md)）。`Existing piece` 必须点名 `ctx.webServer` 与具体围栏模块（`loopback`、`pair-access`、`connection-trust` 或宿主默认 authenticated），`Gap` 只写尚未被围栏覆盖的新 handler/schema 行为。 |
| 会话、工作区与同步状态 | Host/浏览器 Cordis `sessions` 与 `workspaces` 面（`packages/dsh-task-board/src/client/index.ts:175-176`）、`workspaceRegistry`（`packages/dsh-remote-bridge/src/index.ts:174`）、`sessionProjections`（`packages/dsh-ssh/src/remote-projects/mirror.ts:1340`）、通过 `ctx.inject(['taskBoard'], ...)` 消费的宿主权威 `taskBoard` 服务（`packages/dsh-task-board-github/src/index.ts:321`） | 提案自建平行的 JSON/SQLite 镜像、无水位线地定时轮询，或把传输层帧当成领域完成事件。复用地图必须指明哪个 Cordis 服务是权威源、状态应放进 `sessionProjections` 还是 `$DSH_HOME` 下插件自有存储，以及断线重连时的 `reset`/游标语义。 |
| 面向模型的工具、命令与提示词公告 | Cordis `ctx.tools` 注册表（`packages/dsh-task-board/src/index.ts:162-166`）、`ctx.commands.execute`（`packages/dsh-task-board/src/index.ts:333`）、`ctx.systemPrompt.section`（`packages/dsh-task-board/src/index.ts:463`），受默认 `false` 的 `.volatile()` `announceToAgent` 约束（[packages/AGENTS.md](../../../../packages/AGENTS.md) `packages/AGENTS.md:65-71`）；官方槽位 `tool.call.toolview`（`kind: 'keyed'`，`scope: 'session'`，`key` = 工具线上名称；`@deepseek-ai/dsh-client-ui-tool` 的 `src/client/contract/slots.ts:18-23`；用法见 `packages/dsh-agents/src/client/harness-tool-views.ts:6`） | 提案为可选能力加常驻提示词散文、在本可用技能/CLI 或命令时新增内置工具，或通过补丁改聊天 DOM 来渲染自定义工具视图，而不是用 `tool.call.toolview`。复用地图必须记录「工具 vs 命令 vs 技能」的选择、默认关闭的 `announceToAgent` 行为以及确切的 `tool.call.toolview` key。 |
| 浏览器导航与面板席位 | 经 `ctx.slots.inject` -> `ctx.slots.register` 的官方槽位：`settings.section`（`list`/`root`，键为 `id`；`@deepseek-ai/dsh-client-ui-settings` 的 `src/client/contract/slots.ts:75`）、`sidebar.right.pane.tab`（`keyed`/`session`；`@deepseek-ai/dsh-client-ui-sidebar-right` 的 `src/client/contract/slots.ts:43-45`）、`settings.remoteConnection.extensions`（`list`/`root`；`@deepseek-ai/dsh-client-remote-connection` 的 `src/client/slots.ts:27-28`）、`sidebar.footer.action`（`list`/`root`；`@deepseek-ai/dsh-client-ui-sidebar` 的 `src/client/contract/slots.ts:89`）、`conversation.input.right`（`list`/`session`；`@deepseek-ai/dsh-client-ui-conversation` 的 `src/client/contract/slots.ts:362`）、`conversation.session.panel.environment.row`（`list`/`session`；`@deepseek-ai/dsh-client-ui-session-panel` 的 `src/client/slots.ts:94`）；家族槽位 `web-ui.extension`（`keyed`/`root`）与来自 `dsh-web-settings` 的 `webUiExtensions.registerPage` 服务 | 提案只写「在侧栏/设置加一项」而不写 `kind`/`scope` 或 `id` 与 `key` 规则，或只查一次 `slots.spec(name)` 导致席位重声明时丢注册（`packages/dsh-task-board-github/src/client/github/extension.ts:101-107` 用 `slots.inject` 跟随声明）。复用地图必须指明官方槽位或家族 `webUiExtensions` 服务以及独立安装回退席位；类型在浏览器纯度门（`packages/AGENTS.md:51-54`）下走 `@deepseek-ai/dsh-client-ui-slots/client` 的 type-only 导入。 |
| 聊天 Markdown 代码围栏渲染 | 官方槽位 `conversation.chat.markdown.fence`（`kind: 'hoc'`，`scope: 'session'`；`@deepseek-ai/dsh-client-ui-chat` 的 `src/client/contract/slots.ts:441-442`）；参考实现 `packages/dsh-diagrams/src/client/index.ts:10-21` 以可选 `slots` inject 注册 `{ name: FENCE_SLOT_NAME, key: RENDERED_LANGUAGE, id: FENCE_LAYER_ID }` 并提供 DOM 回退 | 提案把围栏渲染当成 `list` 槽，或在已有官方 `hoc` 槽的地方仍挂全局 `MutationObserver` DOM 改写器，与 React reconciliation 对抗并因 class hash 变化失效。复用地图必须写明 `hoc` 包装层语义（`key` 为语言、`id` 为层标识），并把 DOM 回退限制在没有该槽位的视图（[docs/architecture.md](../../../../docs/architecture.md) `architecture.md:202`）。 |
| i18n、样式与皮肤契约 | Cordis `ctx.locale.register(ns, { zh, en })`（`packages/dsh-task-board/src/client/index.ts:99`），`ru` 集中在 `dsh-i18n`（`packages/AGENTS.md:110-113`）；CSS Modules 经 `meta.stylesheets` 注册进官方 `DocumentStyles`、主按钮 token（`--dsw-alias-button-primary-fill` / `--dsw-alias-button-primary-hover` / `--dsw-alias-label-primary-foreground`）与 `data-dsh-plugin` / `data-dsh-part` 属性（`packages/AGENTS.md:55-63,95-99`） | 提案只写「支持 i18n 与皮肤」却不给 locale 命名空间或 `ru` 归属，手注 `<style>` 标签，或拿 `--dsw-alias-brand-primary` 填主按钮（官方主题下它与前景同色）。复用地图行要点名 `NS`、`data-dsh-plugin` 取值与确切的 token 契约，而不是泛泛的样式承诺。 |

结论：就本提案而言，新造的只有 `.agents/notes/README.md` 中的一份治理契约和本篇范例三件套——零新增 Cordis 服务、零新增槽位、零新增脚本、零运行时代码。其余全部是把既有 Cordis 服务、官方槽位与 scratch `DSH_HOME` 探针纪律接进提案评审。

## Never do

- **绝不另建宿主循环或平行会话/账本真值库。** 绝不为了绕过一个缺失 API 而自建与 Host `sessions`、`sessionProjections` 或 `taskBoard` 竞争的消息/事件账本；通过归属 Cordis 服务扩展，或向其归属方提新提案。
- **绝不注册进已退役槽位，也绝不把家族槽位冒充官方槽位。** `settings.plugin.item` 在 DSH 0.2.3 alpha.2 已删除，永远不得作为目标；`web-ui.extension` 与 `web-ui.plugin.item` 永远不得写成官方宿主槽位；已有声明的官方槽位绝不绕过 `ctx.slots` 做全局 DOM 注入（仅在槽位缺席处保留有文档说明的回退，如 `dsh-diagrams`）。
- **绝不在用户真实 `DSH_HOME` 或正在运行的 `dsh web` 上做验证。** 绝不用默认 `~/.dsh` 启动探针，绝不在共享 home 里只靠换端口当隔离，绝不为抢 `ledger-v2.lock` 杀未归因的 PID，绝不在仓库根目录运行写当前目录的解压/归档帮助脚本。
- **绝不把提示词规则、`inject` 列表或许可白名单当作沙箱或鉴权边界。** 绝不拿客户端自报头当信任边界，绝不让安全围栏在异常时 fail-open，绝不把 `announceToAgent` 这类提示词注入开关默认设为 `true`。
- **绝不在无人在线审批时绕过人工审批。** 远程桥、团队/SSH 任务执行与工具审批路径绝不静默自动批准，也绝不因映射了某个会话或 IM 渠道就跳过审批；没有在线授权审批人时默认拒绝（deny）。
- **绝不「为了方便」序列化私有或密钥状态。** 未提交草稿、勾选/预览状态、未共享会话的原始 JSONL、模型 API key/token/cookie 与真实家目录路径，绝不出于默认便利被附进公开同步帧、槽位 `inject` 负载、`systemPrompt` 段落、工具 schema/结果、错误响应体或遥测上报。
- **绝不往复用地图或威胁模型里塞编造的填充条目。** 确实不涉及运行时的提案写 `None (reason)` 并说明原因，绝不编造一个 Cordis 服务或威胁来凑齐标题；编造条目按评审缺陷处理，不算合规。
- **绝不为让复用代码编译去改 DSH 源码 checkout 或宿主包归属。** 不把 `tsconfig` 指向 DSH 源码 checkout，不把 `@deepseek-ai/dsh` 或 `@deepseek-ai/dsh-*` 宿主包放进运行时 `dependencies`，不在浏览器 bundle 中超出 [shared/web-platform.ts](../../../../shared/web-platform.ts) 做 `@deepseek-ai/*` 值导入（`packages/AGENTS.md:34-54`）。

## Alternatives considered

**保留现有散文骨架，继续靠评审者经验把关。** 否决：评审者已经检查 `Status:` 格式与 Owning Note 检索，但提案仍然漏写槽位 `kind`/`scope`、路由 `auth` 模式与隔离 home 的 P0 步骤，因为模板从未要求写这些。不被产物引导出来的经验，无法稳定传递给只读骨架与 brief 的新贡献者或子代理。

**原样照搬 alma 的章节与具体原则。** 否决：alma 的不可协商原则与非目标绑定的是它的双机 Electron/Go 产品形态（一台组织者主机、带本地大脑的成员机、主机可解析的 `alma://` 引用、不做 CRDT、不做主机多租户）。把这些名词搬进 dsh-web 会与 Cordis bundle 挂载及宿主权威的 `sessions`/`taskBoard` 服务冲突。我们改用它的六个结构要素，并把它们绑定到 dsh-web 已核实的 Cordis 与槽位契约上。

**立刻用正则 CI 门禁对所有 note 强检新章节。** 本提案阶段否决：正则能查标题名与表格宽度，却分不清 `ctx.webServer.register` 的真实威胁模型与把字符串贴进单元格的应付写法；一刀切强检还会让旧 `proposed/` note 立刻变红，或诱导作者写填充文字保绿。先落地散文治理契约加一篇完整范例；等惯例稳定后，再按 README 演进闭环补窄而确定的检查（例如新三件套的 sidecar hash 一致性）。

**像 alma 顶部块那样把一句话原则与来源/状态放在 `## Problem` 之前。** 否决：`.agents/notes/README.md` 明确规定前三行是 `# Agent Note: <title>`、空行、`Status: <status>`，正文从 `## Problem` 开始。把散文放在 `## Problem` 之前、或把切换链接插在 H1 与 `Status:` 之间都会违反这两条规则。把 `**Source and status:**` 放在 `## Problem` 末尾、`One-sentence principle` 放在 `## Proposal` 开头，既保留六个要素的醒目位置，又不破坏机器校验的头部框架。

## Acceptance criteria

就本次纯文档改动而言，完成意味着下面列出的仓库产物存在并通过静态检查；本 PR 不启动探针宿主，因为它不交付任何运行时代码。

- **双语文档契约已更新。** `.agents/notes/README.md` 与 `.agents/notes/README.zh.md` 都写明：`Source and status` 与 `One-sentence principle` 的位置；三个规范定制章节（带边界/威胁模型的 `Non-negotiable principles`、以 `Concept | Existing piece | Gap` 对照 Cordis 服务与官方槽位的 `Reuse map`、与暂缓范围及 `Alternatives considered` 区分开的 `Never do`）；`Acceptance criteria` 中的隔离 `DSH_HOME` P0 与禁泄漏数据 canary；旧 `proposed/` note 不追溯改写；以及迁入 `implemented/` 时的归并规则。
- **本篇 note 三件套合规。** `.agents/notes/proposed/process/` 下存在 `2026-12-26-proposal-principles-reuse-never-do.md`、`.zh.md` 与 `.i18n.yaml`；前三行符合规定头部且为 `Status: proposed`；H2 顺序符合 `proposed/` 骨架；用 `scripts/verify-docs.mjs` 的 `signature`/`sigEqual` 验证中英文结构签名一致；sidecar 中两个 hash 分别等于对应文件的 `git hash-object`。
- **静态门禁与链接通过。** `pnpm docs:check` 与 `pnpm emoji:check` 通过；改动文件零 emoji；每个自然段保持在单一物理行；新 note 与两份 README 改动中的所有相对 Markdown 链接目标（以及存在的 `#anchor`）都能解析到真实存在的目标。

采用本契约的提案必须满足的 P0 验收协议（且在本治理 note 自身迁入 `implemented/` 前，必须先在一篇试点能力提案上完整跑通）：

- **Scratch home 与前置基线快照。** 启动任何东西之前，记录 `BASELINE_HOME=$(realpath "${DSH_HOME:-$HOME/.dsh}")`，记录用户正在运行的 `dsh web` 监听 PID（只读 `lsof`/`ss` 查询，绝不发信号），并记录 checkout 的 `git status --porcelain`。创建 `SCRATCH=$(mktemp -d /tmp/dsh-verify-proposal-p0-XXXXXX)`，执行 `export DSH_HOME="$SCRATCH/home"`，断言 `[ "$(realpath "$DSH_HOME")" != "$BASELINE_HOME" ]`，在 `$DSH_HOME/profiles/web` 中只安装试点插件及其声明的依赖（复用 `scripts/e2e-mount.sh` 的 scratch 守卫模式）。
- **带归属记录的启动方式。** 在一次性工作目录下（`cd "$SCRATCH/work"`，绝不在仓库根目录）以导出的 `DSH_HOME` 启动 `dsh web --port 0`（或已验证空闲的 `--port`），stdout/stderr 重定向到 `$SCRATCH/web.log`。记录确切的服务 PID 与子进程 PID 列表（`ps -o pid=,ppid= -g` 或 `pgrep -P`），从 `$SCRATCH/web.log` 解析实际监听的 `http://127.0.0.1:<port>` URL；若运行中探针的 `$DSH_HOME`（通过其进程环境或配置导出检查）不等于 `$SCRATCH/home`，立即拒绝继续。
- **路由与鉴权的可观察结果。** 试点 Reuse map 中列出的每条路由在探针 origin 上、满足授权条件时返回其声明的非 5xx 状态码；未声明 `auth: 'anonymous'` 的默认路由拒绝未认证请求（`401`/`403`）；`auth: 'anonymous'` 回环路由带 `Forwarded` / `X-Forwarded-For` / `CF-Connecting-IP` 代理头或跨源 `Origin` 时拒绝并返回 `403`（依 `docs/engineering-invariants.md:16`）。另挑一条未声明的同级路径确认返回 `404`，证明路由没有注册在过宽的前缀下。
- **`configForms` 与设置的可观察结果。** `ctx.configForms.get(entryId).set(field, value)` 返回 `true` 且只落盘在 `$SCRATCH/home` 内（在 `$SCRATCH` 内定位到写入文件，同时确认 `$BASELINE_HOME` 下无文件变动）。强制宿主拒写（schema 非法值或 scratch profile 只读设置挂载）时返回 `false`，且恢复后的表单快照等于上一次确认值，绝不谎报已保存状态。
- **官方/家族槽位与提示词的可观察结果。** 在访问探针 URL 的真实无头浏览器中（不是独立 Vite 应用），每个声明的官方槽位都在其声明的席位按 `kind`/`scope` 键规则渲染出条目（`plugins.bundle.config` 以包名为 key 出现在对应 bundle 页面；`tool.call.toolview` 在精确工具线上 key 命中自定义视图、不匹配 key 回落通用行）。家族条目同时验证两种情况：`dsh-web-settings` 加载时 `web-ui.plugin.item` 席位有内容且无重复一级卡片；在 scratch profile 禁用 `dsh-web-settings` 行时，`installPluginCard` 回退席位正常渲染且控制台零报错。`announceToAgent` 默认 `false` 时，插件引导文案在所有 `ctx.systemPrompt.section` 文本中均不存在；将其 `.volatile()` 开关打开后恰好新增一个段落，关闭后移除。声明的根容器输出约定的 `data-dsh-plugin` 与 `data-dsh-part`，且无手工追加的 `<style>` 标签。
- **禁泄漏数据：五个 canary 乘五个面组（至少 25 个零命中格）。** 启动前植入五个含 `<runId>` 的唯一取值：(C1) 未提交私有草稿/预览存储中的 `CANARY_DRAFT_<runId>`；(C2) 标记为 secret 的凭据/配置字段中的 `sk-canary-<runId>`；(C3) 同一 `$DSH_HOME` 下未与目标受众共享的第二个会话中的 `CANARY_OTHER_SESSION_<runId>`；(C4) 私有工作区元数据中的 `/home/canary-private/<runId>`；(C5) `$DSH_HOME` 下属于其他插件/区域而非试点所有的文件中的 `CANARY_FOREIGN_FILE_<runId>`。先做正对照：从各自私有归属位置读回每个 canary 确认存在，且每个面组的扫描器断言 `scanned > 0` 个非空负载（扫到空集直接判失败，遵循 `docs/engineering-invariants.md` 的 `scanned === 0` 原则）。随后断言五个 canary 在下面五个面组中全部零子串命中：(S1) 所有公开/匿名/同步/列表/详情/导出路由的 HTTP 响应体（同时断言预期状态码，不能靠 500 藏泄漏）、错误响应体，以及发往非属主连接的 WebSocket 帧；(S2) 所有声明槽位视图的 `document.documentElement.outerHTML`、槽位 `inject` props 与跨插件 store 快照、以及伺服出去的 client bundle 字节；(S3) 所有 `ctx.systemPrompt.section` 文本、工具 `description`/`parameters` schema、`ctx.tools` 执行结果，以及发给非属主查看者的 `sessionProjections` 帧；(S4) `$SCRATCH/web.log`、logger/诊断输出，以及本地桩接收端捕获的出站 HTTP/WS 请求体与请求头（其中 `C2` 还额外禁止出现在发往任何未批准 origin 的 `Authorization`/`Cookie` 头里）；(S5) `$DSH_HOME` 下位于试点声明属主目录之外的所有文件、预期产物之外的 scratch cwd 文件，以及（只读扫描 `<runId>`）仓库 checkout 与 `$BASELINE_HOME`。任意一格命中即判 P0 失败。
- **回收与无干扰证据。** 只终止已记录的探针 PID 及其子进程，经归属核对后用 `ps`/`kill -0` 确认无一残留且无进程持有 `$SCRATCH` 下文件句柄，然后删除 `$SCRATCH`。确认原先运行的 `dsh web` 监听 PID 未变且仍在正常服务，`$BASELINE_HOME` 的 `task-board/ledger-v2.lock` 从未被探针 PID 持有，`git status --porcelain` 与探针前快照一致。PR 证据记录所跑命令、探针 PID 集合、通过的「面 × canary」格数（>= 25）与无干扰检查结果——不粘贴任何真实用户密钥。

## Risks

- **为了凑标题写八股填充，而非真实边界。** 作者可能写出听起来合理但空泛的威胁模型与服务名。缓解：评审拒收没有可核实服务/槽位标识或威胁主体的条目，并允许对确实不适用的章节写显式 `None (reason)`。明知放弃的代价：跨边界运行时功能不再能只写三段随性的非正式提案——起草变慢，换取在写码之前暴露边界错误。
- **模板膨胀吃掉评审上下文。** 复用地图可能膨胀成所有触及文件的清单，反而违背效率目标。缓解：5–12 行目标上限，以及用 `file:line` 引用代替粘贴类型块。明知放弃的代价：不在 Agent Note 正文里穷举每个小工具函数（那部分继续留在包 README 与架构文档）。
- **「永远不做」被误当成永远不能讨论的教条。** 即使是负面保证，也可能超出当初支撑它的部署现实而过时。缓解：每条「永远不做」必须写明所依据的不变量或威胁模型，且只能通过一篇新的交叉链接 superseding note 变更——绝不原地改写旧决策（`implemented/AGENTS.md` 规则）。明知放弃的代价：后来的顺手 PR 不能无声推翻一个曾被明确拒绝的设计。
- **旧 `proposed/` note 结构不一致。** 活跃树中会保留一批没有这三个定制章节的旧提案。这是有意接受的取舍，以避免大规模改动与在途提案流产生合并冲突；评审只对新提案与实质范围修订适用新契约，不去 policing 未改动的旧 note 标题。
- **字面 canary 扫描带来虚假安全感。** 纯子串扫描抓不到变换后的泄漏（重编码、拆片，或摘要丢掉标记却保留了敏感事实），且只覆盖已枚举的面。缓解：提案对负载做变换时同时检查结构化字段与常见编码形态，在 `Reuse map` 中显式枚举外泄面，并在 `Risks` 中写明哪个信道尚未被测，而不是宣称全面无干扰。
