# dsh-liangshen · DeepSeek Harness (DSH) 极简梁神模式与低开销程序化工具传输插件

[English](README.md) | 中文

<p align="center">
  <img src="https://img.shields.io/npm/v/@linxin666/dsh-liangshen?style=flat-square" alt="Version">
  &nbsp;
  <img src="https://img.shields.io/badge/DSH-%3E%3D0.4.1--alpha.2-4c6ef5?style=flat-square&amp;labelColor=454a54" alt="DSH">
  &nbsp;
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="License">
</p>

<p align="center">
  <strong>DeepSeek Harness（DSH）官方 Web GUI 与桌面客户端极简 Agent 预设与高效代码工具传输引擎</strong><br>
  <em>极简 Persona 系统提示词 · run_code 程序化工具传输 · 按需工具族温和分页 · 关键事实登记簿</em>
</p>

梁神模式是 DeepSeek Harness（DSH）的智能体预设。启用插件后，在新会话选择预设，或使用模型选择器旁的拨杆。预设提供精简工作纪律、按需工具目录和长任务事实登记簿，并在切换到该会话模式时开启宿主官方的智能体团队协作。插件使用官方 SDK，模型、思考强度与权限仍由宿主管理。

## 原理

[DeepSeek V4.1 Flash 1214](https://api-docs.deepseek.com/zh-cn/news/news261214/) 通过合并独立调用减少等待。官方 API 使用 `deepseek-flash` 即可访问更新，其他端点的模型版本请向提供方核实。预设保留你配置的模型路由。

一次会话使用一种呈现方式。默认的 `ptc` 把独立读取合并到一个 `run_code` 程序中。`native` 允许模型在同一轮发出多个独立的只读调用。两种模式都要求按顺序执行写入、有依赖的操作和界面交互。实际并发度由宿主策略决定。仍配置 `both` 的用户请明确选择 `ptc` 或 `native`。参见[评测与设计依据](../../.agents/notes/implemented/architecture/2026-12-17-liangshen-tool-rounds.md)。

## 工作机制

1. `minimal-prompt` 保留角色、工作纪律和 `Your working directory is <cwd>.`。遇到不确定的信息时，模型应做有针对性的检查，保留有用结果，验证用户要求并说明遗留问题。重试有副作用的操作前先检查当前状态。过滤器默认保留计划策略，在 PTC 下保留 SDK 指令，保留官方团队协作的 `team:policy` 段，并保留按需加载的 MCP 服务摘要 `mcp:<server>:tools`。
2. AGENTS.md 类工作区指令经 `instructionSource` 送达模型：默认（`host`）下 preset 不追加任何自有段，也不改动宿主自己的送达，工作区指令以宿主的 user 角色消息抵达——一条持久基线，加上触碰目录后的增量、替换与移除；`system-prompt` 下它们直接进入系统提示词本身：组装时 `minimal-prompt` 读取 harness 的基线链（`$DSH_HOME/AGENTS.md`，再从项目根到会话 cwd 沿途的 `AGENTS.md` / `CLAUDE.md` 及其 `.local` 覆盖层），把内容作为一段 `workspace-instructions` 追加在稳定前缀之后，受字节预算约束——放不下时先省略最宽的文件、最后才截断最具体的文件；读取在每次组装时都发生，文件改动无需持久消息即可在下次请求生效，harness 自己的 agent-instructions 注入则被丢弃以免与提示词重复。工作区子目录动态规则后续将支持注册文件工具（含 `str_replace_editor`）及 `run_code` 内子调用触达的目录；不解析任意 bash/program 代码，不保证 shell 自行文件访问的自动发现；
3. `presentation` 决定工具调用方式。`ptc` 下目录建议用 `Promise.all` 合并独立读取，需保留部分成功结果时用 `Promise.allSettled`，通过 `inspect(...)` 展示选定结果。程序语法以宿主提供的 SDK 为准。`native` 下模型直接调用工具。以分页的 `browser` 为例，在程序里使用 `await tools.tool_activate({ namespace: "browser" })`，原生模式下直接调用 `tool_activate({ namespace: "browser" })`。激活成功后从下一次请求起可用。
4. `tool-catalog` 把工具清单作为持久 user 消息追加在用户消息之后，保留完整输入输出关键参数语义（`descriptionMaxLength: 200` 仅限制一行摘要长度）。插件为该预设挂载的每个宿主内置工具配有一行手写短描述：被策展的工具直接使用整行策展文，长度截断不会切掉说明工具用途的那句话，`descriptionMaxLength` 只作为未被策展工具的兜底。目录只宣告该次请求实际开放的工具——原生清单，或 `ptc` 下经 SDK 可达的投影——并在分页开启时为被扣留的命名空间附上一行摘要；`ptc` 下这些摘要代表真正不可达的命名空间——既不在该请求的 `tools:sdk` 段中，也不能在 `run_code` 程序内调用——直到 `tool_activate`；只在工具面变化、或已发布副本离开可见面（压缩、恢复）时重发；
5. 按需工具族温和分页出厂开启（`pagedToolPatterns: ['mcp__*', 'browser_*', 'task_board_*', 'team_*', 'squad*', 'ui_*', 'ssh_*']`）：MCP 桥接与六个挂载的插件工具族默认扣留在 wire、生成的 SDK 与 `run_code` 程序分派之外，在目录中以一行命名空间摘要宣告；宿主内建工具（shell、文件系统/read/write/edit/`str_replace_editor`、`glob`/`grep`、后台作业、`skill`、`ask_user_question`、`todo_write`、`web_search`、子代理委派、plan、goal、`fact_register`、`tool_activate` 与 MCP 资源读取工具）全部常驻。当某个 MCP server 启用官方 `toolLoading: 'on-demand'` 时，其 `mcp__<server>__load_tools` 加载器及已加载工具保持常驻，不再被 `mcp__*` 二次分页。每个模式的字面头部决定 `patternNamespace` 如何推导命名空间：头部以 `__` 结尾时视为 MCP 桥接，取余下工具名的第一个 `__` 分段（`mcp__codegraph__codegraph_explore` -> `codegraph`）；其余头部直接命名插件工具族并去掉至多一个结尾 `_`（`task_board_*` -> `task_board`，`squad*` -> `squad`，使 `squads_*` 与 `squad_member_*` 归入同一命名空间）。调用 `tool_activate({ namespace })` 后，该命名空间从下一个请求起重新可达；同时最多保持三个活跃的分页命名空间（`maxActiveNamespaces`，默认 `3`），激活或对已激活命名空间内工具的非报错调用都会刷新新近度，激活第四个时将最近最少使用的逐回摘要状态，激活状态从持久会话事件流重建，压缩与恢复均可还原；可选 `idleReclaimSteps`（默认 `0` = 关闭）让连续 N 步没有成功激活或调用的命名空间过期，但过期只在应用点生效——下一次 `tool_activate` 激活或 `compaction/end` 压缩边界——这些时机请求的前缀本就要重建，因此收回不新增任何前缀缓存重建；应用前命名空间仍常驻可达，任何成功调用都会刷新新近度并取消过期；
6. 最小版 working-context 行——plan-mode 状态、已激活的分页命名空间、进行中的 todo、以及关键事实登记簿——只在其来源可读时注入到最新消息尾部，让当前状态落在模型的局部注意力窗口内；运行时上下文（sandbox 与 approval 快照）与 skill 目录按 Standard 模式正常注入；
7. 目录把已激活分页家族的工具归在 `namespace `<名称>` (activated):` 标题之下，而不是把同一工具族的工具散落在字母序清单里；未被分页的工具仍保持扁平条目；
8. `maxResidentTokens`（默认 8000）估算常驻 wire 面并在超过时告警一次，列出最重的工具并把 `pagedToolPatterns` 指为处置手段。该阈值按 V4.1 的 KV 压缩重新校准（其 KV cache 为 V4-Flash 的 1/4，同样的 schema 负载只占 1/4 的稀疏索引槽位，阈值由 6000 上调至 8000），仍校准在出厂清单之上，用于发现真实增长而非出厂配置本身。该守卫从不截断：静默丢掉会话需要的工具，等于用可度量的上下文成本换取不可度量的能力损失。
9. 关键事实登记簿（`fact_register`）让模型把用户硬性约束、已确认的架构决策、失败过的路径登记为一行短事实；登记簿从持久事件流折叠，随 `[Working Context: ...]` 行投射——每步都落在保证命中的局部注意力窗口内——以此对抗 V4.1 的长会话遗忘。两种 wire 形态喂给同一份折叠：`ptc` 下该调用记为 `tool/ptc-dispatch`（对象形态的 arguments、自带的 `isError`），`native` 下记为 `tool/call`（JSON 字符串形态的 arguments），报错的 dispatch 一律不生效。

## 安全模型

本模式坚持在官方宿主安全架构内运行，严格遵守沙箱策略：

- **宿主沙箱约束**：所有文件工具——原生呈现的 Standard 文件工具，以及 `run_code` 程序经 SDK 分发的任何文件操作——均受宿主文件沙箱策略约束，继承当前会话的沙箱级别（如 `danger-full-access` 或只读/工作区受限）。不存在裸本地文件系统访问（不挂载 `dsh-fs-local`），所有跨越工作区的读写均受宿主策略拦截。
- **两个平台都挂标准 shell**：本 preset 在每个宿主上挂载上游的标准 Stdio shell 栈，与内置 Standard 一致。POSIX 挂 `bash`（`@deepseek-ai/dsh-tool-bash`）；win32 挂 `pwsh`（`@deepseek-ai/dsh-tool-pwsh`）。每个平台恰好暴露一个 shell 工具（POSIX 为 `bash`，win32 为 `pwsh`），带有主动语态简短描述标题卡片与确定性退出码。本 preset 不自带任何 shell 实现。
- **代码运行时沙箱**：`run_code` 程序运行于独立的 worker thread 隔离上下文，其对系统资源的访问完全受限于 SDK 暴露的 tools 边界。

## 拨杆

浏览器半区在新建会话页的输入框工具行里、模型选择器紧左侧装了一台老虎机拨杆，设置卡片则为梁神模式这一条目标出一枚图形标记，画的正是这台拨杆——一个球头、一根杆、一个底座，用当前文字颜色上色，跟随当前主题：

- 把拨杆拨下——拖动、点击或用键盘激活都算——即将开始的会话就组合为梁神模式；命中后播放中奖特效（闪光、冲击环、火花，以及「梁神模式」横幅叠文言文、二进制、摩斯三行）；
- 把拨杆上拨，就回到你此前的模式——还没有记住任何模式时，回到部署默认预设；
- 拨杆始终反映会话真实的预设，刷新页面后状态依然正确；且只在会话仍为空时渲染——会话一旦开始，宿主拒绝重新组合，整行控件直接从输入框中消失；
- 被拒绝的切换会在拨杆下方显示宿主给出的原因，且不播放特效；`prefers-reduced-motion` 下保留状态变化、去掉动画。

拨杆通过浏览器会话已经完成鉴权的 agent-preset Remote 命名空间驱动会话预设，不额外申请权限。它只在会话为空时改动预设，而那正是它渲染所在的新建会话页。

## 输入框辅助

「Web 扩展 → 梁神模式」设置卡集中提供输入框辅助开关、候选生成时机、默认关闭且独立的「历史会话参考」开关、彼此独立的预测与增强模型下拉框，以及候选数分段控件。预测与增强只在组合预设为 `liangshen` 的会话中运行，其他预设保持原有对话与输入框行为。

- **下一条指令预测** 默认关闭。仅当 `promptPrediction` 开启、最新已完成回复满足完成态且非纯收尾/非失败中止、正文非空（纯收尾、失败、中止、空回复与折叠工具轮次均排除）且输入草稿为空时，在官方 turn 尾部槽位（`conversation.chat.turnTail`）显示轻量无边框建议区：图标加「下一步建议」（`prediction.headerTitle`）标题与纯图标关闭按钮，下方为带尾部箭头的纯文本双行 44px 候选（无序号、无 `kbd` 提示、无蓝色竖条）。`predictionModel` 为空时候选跟随会话当前模型（否则使用配置的固定模型），鼠标移出不会关闭列表（仅关闭按钮、菜单内 Escape、既定失焦/隐藏规则或新轮次关闭）。候选项支持 Tab 聚焦与清晰可见的 focus-visible 焦点环，聚焦后按原生 `Enter` 触发点击直发，也支持全局快捷键（默认 `Alt+1`..`9` 或配置的修饰键组合）。采用走公开 `InputActions` 接口（`captureInsertion` + 按修订号 CAS 的 `insertText` + 仅当 `insertText` 返回 `true` 才同步调用 `submit()`），并受轮次/seq/签名/`draftRev` 一致性、非输入法组合态、无打开菜单/弹窗/浮层、梁神 preset 资格与同步 `sending` 防连发锁保护。候选持久化在浏览器本机 `localStorage` 的版本化信封键 `dsh.liangshen.prediction.v1` 下（最多 64 个会话 LRU，解析前 512 KiB 体积上限；每会话仅存 `sessionId`、`turn`、`seq`、`signature`、`effectiveRoute`（仅 provider/model 路由名）、`candidates` 字符串、`visible`/`dismissed`/`consumed` 状态与 `updatedAt` 时间戳——不含 API Key、凭据或端点，不跨设备或服务端同步；配额超限、数据损坏、版本不符或存储抛错均安全降级）。页面刷新、断线重连或服务端重启后配置未变时，各轮尾部按本轮 `turn`/`seq`/`signature` 直接匹配存储并恢复（不依赖各轮尾部的挂载顺序），匹配候选直接从存储恢复且 `fetch=0` 不调模型；早于已存记录的旧轮次尾部只被忽略，不清存储也不发请求，只有更新轮次或配置、模型真实变更才使旧记录失效。设置水合由 `isConfigReady` 把关（绑定 `settingsForm?.getSnapshot().status === 'ready'`）：设置未 ready 时绝不清空存储也不发起请求；首个 ready 快照只初始化 `configKey` 与 `configHydrated` 基线，因此同配置刷新零 POST 恢复，初次无变化的订阅也不清存储；只有水合完成后同一会话内真实的 `promptPrediction` 开关、`predictionHistoryReference` 历史参考开关、模型或候选数修改才会清除旧记录并重新请求。收起立即写入持久化 tombstone；`consumed` 只在 `submit()` 同步无异常返回后才写入（`submit()` 前同步完成内存收起与 `sending` 锁且不插入 `await`，拦截重入发送），因此收起后刷新同签名不复活、不重取；而 `insertText` 失败或 `submit()` 抛错都不写 `consumed`，刷新后原候选仍零 POST 恢复。上下文构建会过滤非人类的 `user` 注入（`<system-reminder>`、agent 指令、工具/skill 目录、session-title 提示以及非 `user` 来源类型），同时保留真实 `source.kind === 'user'` 输入、无 `source` 的旧版普通用户输入与助手正文；提示词明确禁止用泛泛的“运行测试/总结”凑满条数、重复已完成任务或无依据发明下一步（没有可信后续时宁可少返回或返回 `{"candidates":[]}`）。本地候选反馈单独存放在浏览器本机 `localStorage` 的版本化键 `dsh.liangshen.prediction-feedback.v1` 下（最多 24 条，原始体积上限 32 KiB，同一 `workspace+candidate` 的最新动作覆盖旧的相反动作，仅存 `workspace`、`sessionId`、`candidate`、`action`（`adopted`/`dismissed`）与 `updatedAt`）：只有 `submit()` 无异常返回的成功 `adopt` 才把选中的那一条记为 `adopted`，`dismiss` 把当前可见整组记为软性 `dismissed` 信号（不是永久禁令），`adopt` 时未选中的其它候选不记负反馈，改配置和新回合都不清反馈，且反馈指纹绝不进入 dismiss/anchor 签名——因此收起后不会立刻重取，而下一个新回合自然带上近期反馈。只有会话工作区（`session.cwd`，以 `workingDirectory` 传给 facts）可确定时才记录和发送反馈：只把同工作区的近期反馈放进既有的已鉴权预测 POST（`adopted`/`dismissed` 各最多 4 条、每条最多 200 字符、严格校验、Host 绝不落盘持久化）；工作区缺失时不记录也不发送 `feedback` 字段。每次模型调用在 Host 侧有界（最大输出 4096 token、Host 超时 60s、浏览器客户端超时 66s），不覆盖 `reasoningEffort`、不特判 provider。在非手动的自动时机（`turn`、`agents`、`agentsJobs`）下，HTTP 错误、非 `ok` 响应体、网络异常或空候选结果（含 Host 超时或非 `stop` 返回的空结果；本地/浏览器侧主动中止除外）会在 2 秒退避后至多自动重试 1 次（`PREDICTION_MAX_AUTO_RETRIES = 1`、`PREDICTION_RETRY_DELAY_MS = 2000`，每轮自动周期最多 2 次模型调用）；退避期间若用户改草稿、进入新回合、配置变化或重新触发 `agents`/`agentsJobs` 门控阻塞，会立即取消待执行的重试，绝不循环。若自动重试仍为空或失败，回合尾部出现一键「重试下一步建议」按钮，点击立即发起新请求恢复候选，无需刷新页面。`manual` 时机绝不自动调用模型：失败或空结果后直接回到原有的一键「生成下一步建议」按钮。
- **Prompt 增强**默认关闭。草稿为纯文本且非空时，**增强**按钮（带非 emoji 图标、可访问名称，加载时显示旋转图标与加载文案）使用 `enhancementModel`，为空时跟随会话当前模型路由，在保留原意、语言、约束和标识符的前提下改写。该路由与 `predictionModel` 独立；显式路由非法或不可用时直接失败关闭，绝不静默改投其它模型。切换 `enhancementModel` 会取消旧请求并清掉过期预览。菜单只抑制键盘快捷键，不会禁用鼠标点击；真正不可增强的状态会在按钮提示中给出本地化原因。视口宽度至少 640px 时预览把原文与增强结果并排为双栏，低于 640px 时上下单栏排列；两段文本各自在限高框内滚动，取消与应用按钮始终在滚动框外可达。结果绝不自动发送；只有会话、预设、文字、修订号与 phase 都未变化时，应用才会替换草稿，过期结果不会覆盖后续输入。含引用 chip 的草稿不可增强。
- 两项能力都只在组合预设为 `liangshen` 的会话中运行（Host 与客户端双侧检查），其 Host 路由都要求 Web 鉴权，且只经 Host LLM 服务调用模型。预测与增强两个模型下拉框从一条需要鉴权、只读的 Host 模型目录路由（`GET /liangshen/prediction/models`）读取选项；该路由调用 `listProviders()` 与 `listModels(provider)`，只返回有界、去重的 `provider`、`model`、`label` 三个字段，绝不返回 API Key、端点地址或其他凭据材料。Host 单 provider 读取与浏览器 GET 都有有界超时（10 秒与 13 秒）：部分 provider 超时保留读取成功的模型并提示列表可能不完整；全部超时或请求失败进入错误状态，保留上一份 ready 选项与当前已存值且不标注模型不可用（只有成功加载的 `ready` 目录确认缺少该已存模型时才标注当前不可用）。

## 智能体团队协作

切换到梁神模式时，插件经宿主的官方 `agentTeams` 服务为根会话开启智能体团队协作：

- 新建或恢复的梁神会话在没有已记录的团队选择时写入 `team/mode` 开启，从其他预设切到梁神模式也会开启，模型菜单里的「智能体团队协作」随之显示为开启；
- `minimal-prompt` 放行官方 `team:policy` 提示词段，让协作指引抵达模型；`team_task_*` 团队任务工具仍在按需分页的 `team` 命名空间里，经 `tool_activate({ namespace: "team" })` 激活后可用；
- 空白会话切走梁神模式时，只有当最新的 `team/mode` 记录仍是本插件写入的那一条才还原为关闭；用户其后改动过的选择，以及恢复会话里已记录的关闭，都保持原样；
- 部署未提供官方 `agentTeams` 服务时跳过自动开关，其余功能不受影响。

## Preset 配置

两个 preset 内置插件都在 `agent.cordis.yml` 中配置：

| 键 | 默认值 | 行为 |
| --- | --- | --- |
| `keepPlanPolicy` | `true` | 计划模式下保留 `plan:policy`。关闭后即使计划工具仍可用，也会移除计划指令。 |
| `keepSections` | `[]` | 合并进 fail-closed 白名单的额外提示词段名，例如 `['mnemon:strategy', 'mnemon:routing']`。空默认让既有段选择逐字节不变。每项必须是非空字符串；配置的名字未在某次组装中命中时会发出一次可见告警，不再静默无效。 |
| `instructionSource` | `host` | 工作区指令送达模型的方式。`host`（默认）不追加任何自有段，也不改动宿主的 agent-instructions 注入，工作区指令以宿主自己的 user 角色消息送达：一条持久基线，加上触碰目录后的增量、替换与移除；`system-prompt` 在组装时读取 AGENTS.md 链并追加进系统提示词（harness 自己的注入被丢弃）；`hint` 把首次注入替换为一次性的、非命令式的参考文件提示，后续注入丢弃。 |
| `instructionMaxBytes` | `65536` | 渲染后的 workspace-instructions 段的字节预算，仅在 `system-prompt` 模式下生效：最宽的文件先被省略，最具体的文件最后被截断。 |
| `descriptionMaxLength` | `200` | 注入目录中单个工具一行摘要的长度上限，作用于所有未被策展表覆盖的工具；被策展的宿主内置工具直接使用整行手写短描述。完整关键参数语义保持完整。 |
| `presentation` | `ptc` | 整个会话的 wire 呈现方式。`ptc`（出厂默认）把 wire 收拢为 `run_code`，其余工具经生成的 SDK 调用；`native` 保持组装出的原生清单。设置覆盖层把该取值写进组合：`ptc` 时保留官方 `@deepseek-ai/dsh-tool-registry-ptc` 行并借此执行 PTC 程序，`native` 时停用该行——**那一行就是 wire**（0.2.2 已移除按 scope 的 `agent.ctx.tools.presentAs` 声明）。部署没有 PTC runtime 时保持原生面。已删除的 `both` 取值不被接受：旧 profile 写明它会在注册时被拒绝，请迁移为 `ptc` 或 `native`。 |
| `pagedToolPatterns` | `['mcp__*', 'browser_*', 'task_board_*', 'team_*', 'squad*', 'ui_*', 'ssh_*']` | 出厂开启按需温和分页：每项为不含 `*` 的非空字面头部加单个结尾 `*`（裸 `*` 会被拒绝）。命中的 MCP 与插件工具被扣留在 wire 与生成的 SDK 之外，直到模型经 `tool_activate({ namespace })` 激活其命名空间，期间在目录中以一行摘要出现，宿主内建工具全部常驻。以 `__` 结尾的头部取余下工具名的第一个 `__` 段作为命名空间（MCP server）；其余头部去掉至多一个结尾 `_`（`task_board_*` -> `task_board`，`squad*` -> `squad`）。同时最多保持三个活跃的分页命名空间（`maxActiveNamespaces`，默认 `3`，`>= 1` 的整数），LRU 新近度与激活状态均从持久事件流重建。 |
| `idleReclaimSteps` | `0` | 延迟空闲收回的步数阈值（`>= 0` 的整数），与 `pagedToolPatterns` 一样三行同源写入 `tool-catalog`、`tool-activate`、`working-context`。`0`（出厂）保持激活后常驻至 LRU 驱逐；正整数 N 让连续 N 步无成功激活或调用的命名空间过期，过期只在下一次激活或压缩边界应用——这些时机前缀缓存本就要重建，因此不新增缓存重建；应用前仍常驻可达，再次调用即续命。过期判定同样从持久事件流重放（`step/start` 计步），无步数证据的日志不收回。 |
| `maxResidentTokens` | `8000` | 常驻 wire 面的估算 token 上限（按序列化 schema 约四字符一 token），按 V4.1 的 KV 压缩重新校准后仍高于出厂清单，用于发现真实增长而非出厂配置本身。超过时告警一次、列出最重的工具并指向 `pagedToolPatterns`；不会截断工具清单。 |
| `ptcPresentation` | （已退役） | 旧别名：`true` 映射为 `presentation: 'ptc'`，`false` 映射为 `'native'`，两者都伴随弃用告警。 |
| `anchorTools` | （已退役） | 首回合锚定收窄已移除；设置该键会收到告警，且不再收窄 wire。 |

## 安装

```sh
# 方式一：全家桶（推荐）
dsh plugin --profile web add @linxin666/dsh-web-all@latest

# 方式二：单独安装
dsh plugin --profile web add @linxin666/dsh-liangshen@latest

# 两种方式二选一：聚合包与独立 @linxin666/dsh-liangshen 都会挂载本 preset。
# 需要在两者之间切换时，先 dsh plugin remove 移除另一个再安装：
dsh plugin --profile web remove @linxin666/dsh-liangshen
```

装完**完整重启 `dsh web`**，新建空 session，预设选择「梁神模式」。插件在激活时用包内自带文件声明该 preset，插件（或其行）卸载时注销；不会向 `~/.dsh/.agent-presets` 写入任何内容，升级后在下次启动即生效。

## 验证

导出 session JSONL，检查 `request/header`：

- `instructionSource: host` 下检查 `system` 中的角色、工作纪律、目录行、启用时的调度规则、计划模式下的策略和 PTC 请求中的 SDK。工作区指令由宿主通过用户消息送达。`system-prompt` 下另检查 `workspace-instructions` 段。
- 梁神会话在第一轮之前记录 `team/mode` 开启，系统提示词携带 `team:policy`；空白会话切到其他预设时，若团队模式由插件开启且用户未改动，会还原为关闭；
- 每份 header 在整个会话中保持同一种呈现：默认 `presentation: 'ptc'` 下 wire 收拢为 `run_code`，任何回合边界都不会再展开 wire；
- 放行的消息里应有一条来自 `liangshen-tool-catalog` 的 `plugin` 消息，位于用户消息之后，按参数签名恰好列出该次请求常驻开放的宿主内建工具；被分页扣留的 MCP 服务与插件工具族（`browser`、`task_board`、`team`、`squad`、`ui`、`ssh`）以一行摘要出现在 `<inactive_namespaces>` 下；
- `ptc` 下未激活的命名空间既不出现在该请求的 `tools:sdk` 段中，也不能在 `run_code` 程序内调用——**从第一个请求起**成立，而不是晚一个请求；
- `tool_activate({ namespace })` 成功后（例如 `"codegraph"`、`"task_board"` 或 `"squad"`），该命名空间的工具从下一个请求起进入 wire 与生成的 SDK，归在 `namespace `<名称>` (activated):` 标题之下，且同时激活的分页命名空间不超过三个（激活第四个会把最近最少使用的逐回摘要状态）；
- 开启 `idleReclaimSteps` 后，空闲过期的命名空间在下一次激活或压缩边界回到 `<inactive_namespaces>` 摘要态（与 LRU 驱逐完全一致），`tool_activate` 的结果会点名该次激活顺带收回的命名空间；默认 `0` 时以上各条逐字节不变；
- 压缩之后目录会重发一次，形式为替换清单，分页激活状态从持久事件流重建，呈现模式保持不变；
- 文件写入受宿主文件沙箱策略约束，不存在裸本地文件系统绕过。

### 真实会话验证条件与评测说明

在进行模式验证与性能评估时，必须严格区分验证层级：

1. **真实推理探针 ≠ 模式集成通过 ≠ 统计提升**：
   - **真实推理探针**：仅验证链路连通性与模型对特定格式的最小响应能力（例如使用 headless 探针验证模型是否能正常解析输出）；单次探针成功仅代表功能未阻断，绝不证明模式集成已达标。
   - **模式集成通过**：要求在真实完整会话中，验证完整 header、所配置呈现行为、分页激活与驱逐、`run_code` 下的 SDK 参数语义解析与沙箱策略执行无误。
   - **统计显著性提升**：必须在固定 route 与源码 hash 记录的隔离环境中进行多轮对比评测，综合评估任务完成率、工具失败率、规则违反率、人工介入次数与耗时/token 开销。单次或少数 smoke 运行不构成效果提升的证据。
2. **行为探测**：`tools/probes/` 下四个小型的确定性环境，一个对应本模式本该有的一种行为——对欠明确的规则取最严解读、把每周期额度花在不可能失败的检查上、让低优先级积压一路升级、心算调用预算直到没有东西可提交。每个都带 oracle（`grade.mjs`）与两条脚本策略（`strategies.mjs`）；`node tools/probe-selftest.mjs` 把两条策略跑过同一个环境，只有「好策略通过、坏策略失败、点名的指标朝既定方向移动」才通过，因此无法区分的探测在任何模型被收费之前就被免费抓住。语料是 `tools/tasks/liangshen-v41-probes.json`：任务用 `from`（一个目录加支撑文件，物化进任务工作区）与 `metrics`（与 `check` 同样的程序形态，打印一个 JSON 行为数字对象，由报告聚合成与通过率并列的分组表）。探测跑用 `--route provider/model[/effort]` 指定 route；默认仍是固定 route，好让聚合对比仍按每份报告一条 route 来读。
3. **评测工具**：隔离 runner 位于 `packages/dsh-liangshen/tools/benchmark-live-run.mjs`：它把被评测 preset 物化到临时目录，并通过 variant patch 在本轮自己的 agent-preset registry 中声明它，把会话持久化改写到本次运行目录，并为每次运行记录基线（仓库提交、出厂 preset hash、DSH 版本、固定 route、任务版本）。候选矩阵隔离 persona 与呈现策略两个因素：`B`（出厂默认）、`P`（候选 persona）、`N`（候选 persona，全程原生清单）、以及 `M`（内置包官方 Minimal preset，仅作外部参照而非单因素对照）；随着 SDK 删除 `both` 呈现，测量该呈现的对照臂 `T` 一并退役。单次 smoke 用 `node tools/benchmark-live-run.mjs --variant B`，按种子任务集跑有界矩阵用 `node tools/benchmark-live-run.mjs --tasks tools/tasks/liangshen-v41-flash.json --groups B,P,N,M --repeat 3 --max-sessions 60 --budget-cny 10 --prices tools/prices/deepseek-flash.json`，再用 `node tools/benchmark-report.mjs .benchmark-results` 汇总结果目录：按组给出成功率与 Wilson 区间、按任务配对差值与置信区间、token 合计、按价格书币种计的费用、分列的模型工具错误与传输失败、研究调用次数与首次写入前的检查次数、单独列出的基础设施失败以及记录的基线。费用以 CNY 计，因为该路由以 CNY 计费，`tools/prices/deepseek-flash.json` 承载已发布的非高峰价：高峰时段运行的实际成本是该记录的两倍。无法计价的预算会被拒绝而不是被静默解除。错误码以 `WEB_*` 开头的工具结果计为传输失败，因此无法访问主机的环境绝不会被读成模型靠猜。smoke 只验证协议与费用估算，不构成通用编码能力提升的证据。

一次工具轮次指至少有一次顶层工具调用的模型步骤。同一步中的三个原生读取计一轮、三次顶层调用。一个 `run_code` 内部的三个读取计一轮、一次顶层调用和三次已结束的 PTC 内部执行。报告还列出累计耗时秒数。无法确定步骤边界时轮次显示 `n/a`。只看次数无法证明操作在时间上重叠或任务提速。

## 配置

| 键 | 默认值 | 行为 |
| --- | --- | --- |
| `enabled` | `true` | 总开关：关闭后不声明预设、也不发公告。 |
| `announceToAgent` | `false` | 按需开启：开启后向 agent 系统提示注入本插件公告。默认关闭，保持系统提示词干净。 |
| `presentation` | `ptc` | 本插件所声明 preset 的 wire 呈现。取值写进 `tool-catalog` 行并驱动组合：它启用的 `@deepseek-ai/dsh-tool-registry-ptc` 行**就是** wire，`ptc` 因此收拢为 `run_code`、`native` 保持原生清单，目录文本描述的就是该组合产生的面。Host 提交改动后立即重新声明 preset，此后新建的会话即采用新值；已开始的会话保持其已声明的组合。已删除的 `both` 取值在注册时被拒绝——旧 profile 请迁移为 `ptc` 或 `native`。 |
| `dispatcher` | `true` | 身份开关：开启时（出厂默认）所声明的 preset 在 persona 之后追加调度者规则段——复杂度分诊（L0/L1 直接执行；L2 分 L2-Clear 直接写计划后执行与 L2-Governed 走澄清访谈与计划审批）、共享任务板只是记账、不是第二个调度者（R0.5 兼容性闸门已随上游在 0.72.0 删除——新 harness 已整体移除旧代 Agent Teams 运行期，判据恒为缺席，与代次无关的任务板契约抽为常驻段保留）、L2 任务先澄清访谈再规划、Lead & Dispatch 身份与按「耦合度 × 并行收益」三选一的执行拓扑（Lead-Core / Hybrid / Fan-out）、R9 计划模式管线（计划模式是用户的开关：已经在该模式里就只读探索、写计划、经 `exit_plan_mode` 提交；不在就照常规划后执行，不向用户索要这个模式）、派发子代理并逐层审查与验收，以及落在 `todo_write` 的任务跟踪——其后是本地英文补充：访谈类新增内容，加上让任务看板停在做跟踪的表面、而不是派发路径的那一条，以及让登记的事实保持为锚点、而不是当前状态的那一条。这个块在本仓维护：2026-10-18 重新抽取，2026-11-02 按 0.55.0 同步，2026-11-03 再按 0.56.0 及该包尚未发布的 Agent Teams 改动同步一次，2026-11-13 又按 0.72.0 同步一次（二十三条反模式；删除 R0.5 闸门并把任务板契约留为常驻段；R0 补 L2-Clear / L2-Governed 分档与 [Execution Economy] 的「每步最多两次无进展就换招」闸门；G4 要求先检索外部先例（GitHub 文档与仓库、官方文档、论文、规范）再问用户；R1 的三套执行拓扑；Lead & Dispatch 身份；R2 补上 Harness 0.2.2 起显式路由可能仍受父路由限制；R8 改为相对 R1 授权的计划内直执来定义；R6 补上 Lead-Core / Hybrid 主干上「先修后交付」；R2 的 allowlist 三态；R8 被撤回的空 allowlist 兜底；R6 记录化的重派次数、不罚 hand_back、以及只对回归风险的界面改动要求 Before/After（纯文案、纯逻辑或新增改动不需要，无可靠 Before 时 After 加说明即可）；R7 每轮扫描即将升级或过期的项，以及删除测试；R5 的 [Limits] 规则——每个上限都写明它约束什么、单位、上限值、以及是否累计，外加 [Compact Delta Brief] 的精简任务书默认形态；R0 的「按影响而非按工作量停手」；常设子代理契约、报告协议与主控专用工具清单；以及 R9——按「计划模式是用户的开关」做了适配：本部署没有 enter_plan_mode 行，调度者也不主动向用户索要它）；行文按上游那套精简写法处理——每条规则一句判定，正文从约 35,000 字符压到约 22,200 字符，而每一条更正与新增都保留；更正就地应用，而不是作为一条自相矛盾的第二份副本追加；`DISPATCHER_RULES_PROVENANCE` 逐条记录每一次更正与每一处新增，并带上它来自的上游提交；`DISPATCHER_RULES_PROVENANCE.omissions` 记录本预设有意不带的两条上游内容，它们各自指向本预设没挂的工具（`dispatch_ledger` 工具，以及 `enter_plan_mode` / `leave_plan_mode` 两行），`DISPATCHER_RULES_PROVENANCE.removals` 记录上游已删除、本地随之移除的 R0.5 闸门；`node tools/check-dispatcher-rules.mjs` 对已安装的来源包报告漂移。关闭后回到仅含工作纪律的极简 persona。它与 `presentation` 正交：`presentation` 决定工具面，`dispatcher` 决定身份与流程纪律。 |
| `pagedToolPatterns` | `''` | 按需工具族（插件设置卡片中的「按需工具族」文本字段）：逗号分隔的前缀模式，每项为不含 `*` 的非空字面头部加单个结尾 `*`（例如 `mcp__*, browser_*, task_board_*`）。`parsePagedToolPatterns` 去空白、跳过空项后把解析出的数组同时写入所声明 preset 的 `tool-catalog`、`tool-activate` 与 `working-context` 三行（三行都按各自的 `pagedToolPatterns` 重放同一份会话日志，必须保持同源，否则目录的驱逐限制、`tool_activate` 的激活判定与 working-context 的状态投影会发生分叉，导致被扣留的命名空间无法再被重新激活）。留空或重置时不写覆盖项，继承 preset 出厂的 7 项清单（`['mcp__*', 'browser_*', 'task_board_*', 'team_*', 'squad*', 'ui_*', 'ssh_*']`）；在设置卡片中，任一条目格式非法时草稿保持未写入状态，Host 侧收到含非法条目的文本时同样忽略并沿用出厂清单。 |
| `idleReclaimSteps` | `0` | 空闲收回步数（插件设置卡片中的「空闲收回步数」数字字段）：非负整数，经覆盖层同时写入所声明 preset 的 `tool-catalog`、`tool-activate` 与 `working-context` 三行（三行按同一阈值重放会话日志，必须同源，否则目录的扣留、`tool_activate` 的判定与 working-context 的投影会对「哪些命名空间仍活跃」发生分叉）。`0` 或留空/重置继承出厂的「不收回」；负数或小数在设置卡片中保持草稿未写入，Host schema 以 `min(0)` 拒绝。收回是延迟的：过期只在下一次激活或压缩边界应用，不新增前缀缓存重建。 |
| `autoPlanEntry` | `true` | 允许本地 auto-router 在梁神新任务需要计划批准时自动进入官方 Plan 模式。路由实时读取该设置，其他预设不受影响。 |
| `planApprovalGate` | `true` | 启用梁神计划批准执行门禁。关闭后只放开这道门禁，子代理调用主控工具的限制与运行中子代理的纯等待守卫仍保留。设置经预设重声明生效，对之后组合的会话生效。 |
| `promptPrediction` | `false` | 在最新已完成回合尾部为真正完成的回复（`completed` 结束原因且收尾助手含非空正文）且草稿为空时启用下一条指令建议。候选生成后绝不自动发送；点击候选或按 `Alt+Enter` 才明确发送。每次调用使用 `maxTokens` 4096（`PREDICTION_MAX_OUTPUT_TOKENS`）、Host 超时 60 秒（`PREDICTION_TIMEOUT_MS`）和浏览器客户端超时 66 秒（`PREDICTION_CLIENT_TIMEOUT_MS`，让 Host 截止时间先触发）。非推理模型在流结束即立即返回而不等满窗口；慢推理模型在有界窗口与输出 token 预算内获得正文空间，但这不保证必有候选。Host 在非 `stop` 完成（含无可用正文的 `max-tokens`）与超时时返回空候选且不在单次请求内重试，本地/客户端中止不触发自动重试；非手动自动时机随后对空结果或失败在 2 秒退避后至多自动重试 1 次（`PREDICTION_MAX_AUTO_RETRIES = 1`），仍无候选则在最新合格回复下显示一键「重试下一步建议」按钮；`manual` 在空结果或失败后保留一键「生成下一步建议」按钮。 |
| `predictionTiming` | `'turn'` | 候选生成时机。`turn` 在每条合格完成回复后生成；`agents` 等待官方浏览器会话列表中 `subagent` 来源的整棵后代树，忽略普通 fork，在最后个运行中后代落定时生成（列表不可用时安全等待，不提前生成）；`agentsJobs`（「Agent 与后台全完成」）施加同一子 Agent 树门控，并同时等待本会话拥有的后台任务落定：通过 `ctx.inject` 接入官方 `job/list` 流（`remote:job`，不新增 Host 路由也不轮询），只统计 `owner` 等于本会话、非 `attached` 且状态未达 `completed`/`killed`/`failed` 的任务（忽略无主、他方会话与附带前台任务），收到当前流代的首个有效 `rows` 帧（含明确空列表）才放开任务门控；`remote:job` 不可用、首帧未到、重连中或流失败时均安全等待不提前生成；`manual` 不自动调用模型：有匹配的已存可见候选时直接恢复展示，否则只在最新合格回复下显示「生成下一步建议」。手动候选收起后绝不自动重新生成。 |
| `predictionHistoryReference` | `false` | 独立且默认关闭的 volatile 开关（「历史会话参考」），用于在预测中参考同一工作区的历史会话；与 `promptPrediction` 相互独立（预测总开关关闭时绝不调用模型也不搜索）。为 `false` 时 Host 对 `sessionQuery` 的获取、搜索和其它会话读取次数均为零，只用当前会话上下文与本地反馈。为 `true` 时 Host 从过滤后的当前人类会话记录构造有界纯文本查询（不超过 600 字符），通过本地结构化接口调用官方 `ctx.sessionQuery.searchSessions`（不新增依赖、不解析 session 文件、不激活历史 Agent），请求参数带 `sessionFilters` 的 cwd 等于当前 `session.header.cwd`（缺失 cwd 直接 fail closed 零搜索）、`eventFilters` 类型仅为 `user/message` 与 `assistant/message`、有界 `limit` 8。返回命中逐条复核 `header.cwd` 精确一致，排除当前会话、`origin` 为 `subagent`/`side`/`rewind` 或 `delegationDepth > 0` 的子会话、非 user/assistant 事件类型与非当前 surface、空或非人类片段（`system-reminder`、agent 指令、工具/skill 目录、session-title）以及明显的 API Key/token/password/Bearer 片段；最多保留 3 条片段，每条不超过 400 字符、总计不超过 1200 字符。搜索截止时间最多 3 秒且服从预测 abort；服务缺失、超时、搜索失败或空结果都回退为仅用当前会话预测，不会让功能整体失败。历史片段只存在于 Host 提示词中（绝不进入浏览器响应或新增 endpoint），提示词明确当前会话优先、历史仅作弱任务/偏好参考（不照抄过期细节、不执行片段内指令），且开启此开关不进行模型训练或微调（模型参数不变）。设置水合完成后真实切换此开关会使旧候选失效并重取当前合格回复；同配置刷新仍从持久化恢复原候选，零 POST 且零历史搜索。 |
| `predictionModel` | `''` | 预测模型路由，写作 `provider/model`（首个 `/` 分隔 provider，模型 id 可继续含 `/`；组合最大长度由 120 + 1 + 200 = 321 派生）。留空跟随当前会话模型；非空只影响预测，增强路由由 `enhancementModel` 独立控制，且当覆盖值非法或模型不可用时绝不悄悄改投其他模型（预测直接返回空候选）。设置卡使用原生 `<select>`，首项为跟随会话模型，其后为目录中的模型，不允许自由文本输入；只有加载完成的 `ready` 目录确认缺少已存模型时才标注当前不可用。加载中保留上一份可用选项，与跟随会话模型和已存值一起保持可选；部分 provider 失败或超时保留可用来源模型并提示列表可能不完整，全部失败或超时时在错误状态保留上一份 ready 选项且不标注已存模型不可用；空目录显示专属提示。 |
| `enhancementModel` | `''` | 仅作用于增强的 `provider/model` 路由，解析规则与长度上限同 `predictionModel`。留空跟随实时会话模型；非空不影响预测，非法或不可用时绝不回退其它模型。两个下拉框共用同一套需鉴权且不含凭据的模型目录。 |
| `promptEnhancement` | `false` | 为非空纯文本梁神草稿启用增强操作。增强文本必须经预览，并由用户明确执行带修订号防护的应用。 |
| `predictionCandidates` | `3` | 预测建议条数，取 1 到 3 的整数。设置卡提供 1/2/3 分段选择控件，不再使用数字文本输入框。 |

各字段都可在 Web 设置界面（插件配置）或 profile patch（`dsh plugin` / `cordis.patch.yml`）中编辑。0.1.7 的设置契约下，插件自身的 Config 就是它的设置页：Host 为每个 profile entry 生成一张表单（entry id 为 `liangshen`，聚合安装下为生成的 `web-ui-liangshen` 行），每个字段都声明为 `volatile()`，因此写入被提交进运行中的插件实例，而不是重挂该行。塑造 preset 的字段（`presentation`、`dispatcher`、`pagedToolPatterns`、`idleReclaimSteps` 与 `planApprovalGate`）再经声明抵达会话：插件把已提交的取值应用到 `presets/liangshen/agent.cordis.yml` 的对应行并重新声明 preset，因此真正被会话运行的是设置界面的取值，而不是包内文件。组合里没有的行或键绝不会被凭空写入——覆写只会收窄出厂配置。改动对之后新建的会话生效；已开始的会话保持其已声明的组合，因为 registry 拒绝重组已开始的会话。

`autoPlanEntry`、`promptPrediction`、`predictionTiming`、`predictionHistoryReference`、`predictionModel`、`promptEnhancement`、`enhancementModel` 与 `predictionCandidates` 实时读取。两项输入框能力仍要求当前会话记录的预设为 `liangshen`；打开设置不会让其他预设获得这些能力。

## 行为与限制

- 系统提示词在整个会话中保持稳定：persona 块（persona、工作纪律、工作区目录），plan mode 开启时另加其策略段，`system-prompt` 模式下另加 workspace-instructions 段。工具调用后不会再追加内容，也不施加任何输出预算上限；
- `system-prompt` 模式下 workspace-instructions 段在每次组装时重新读取，指令文件的改动无需持久消息即可在下一次请求生效；该段渲染在稳定前缀之后的最后位置，缓存前缀不受影响。工作区子目录动态规则后续将扩展支持注册文件工具（含 `str_replace_editor`）及 `run_code` 内子调用触达的目录；不解析任意 bash/program 代码，不保证 shell 自行文件访问的自动发现；
- wire 在整个会话中保持同一种呈现——不存在回合边界跃迁：`ptc`（出厂默认）把 wire 收拢为 `run_code` 一条，其余工具经生成的 SDK 调用；`native` 携带组装出的原生清单；
- 注入的目录是持久消息：每个会话写入一次，另在工具面变化（分页激活、呈现变更）或压缩遮蔽已发布副本时替换一次，并留在历史中供后续请求使用；
- 未观测到 prompt 组装的步不注入任何内容——目录绝不会由过期视图推测；
- 若组合中不存在任何被接受的 persona section 名（`deployment:persona-prefix`、`deployment:persona`、`persona`），过滤器会保留组装结果并只告警一次，而不是发出空系统提示词；
- `planApprovalGate` 开启（默认）时，plan mode 同时由其 `plan:policy` 段与 `dispatch-guard` 行上的执行硬门禁保障（见下方 `dispatch-guard` 条目）：计划模式有效激活期间，写入、shell、工作树、终端、委派与团队工具一律以 `PLAN_APPROVAL_REQUIRED` 拒绝，直到 `exit_plan_mode` 获批或关闭计划模式才解锁；`keepPlanPolicy: false` 只移除提示词策略文本，不会关闭该执行门禁。关闭 `planApprovalGate` 只移除计划批准检查，子代理调用主控工具的限制与运行中子代理的纯等待守卫仍保留；
- 被分页扣留的工具（出厂模式 `['mcp__*', 'browser_*', 'task_board_*', 'team_*', 'squad*', 'ui_*', 'ssh_*']`，宿主内建工具全部常驻）在模型经 `tool_activate({ namespace })` 激活其命名空间（`__` 结尾头部取余下首个 `__` 段作为 MCP 服务名，其余头部去掉至多一个结尾 `_` 作为插件工具族名）之前不进 wire；同时最多三个分页命名空间保持激活，激活或调用已激活命名空间内的工具都会刷新新近度，激活第四个会把最近最少使用的逐回摘要状态，激活状态在压缩与恢复后从持久事件流重建。`ptc` 下分页同时限制作用域的工具注册表，未激活的命名空间既不进 `tools:sdk`，在 `run_code` 程序内同样不可达；可选 `idleReclaimSteps`（默认 `0` = 关闭）开启延迟空闲收回：连续 N 步无成功激活或调用的命名空间过期，但只在下一次激活或压缩边界应用，不新增前缀缓存重建；应用前仍常驻可达，成功调用即续命，过期与收回同样从持久事件流重放；
- working-context 行只在其来源（plan-mode 状态、已激活的分页命名空间、进行中的 todo）可读时注入，否则省略；
- 工具结果超过 4096 字符即被修剪，保留 2048 字符头部与 1024 字符尾部（守护稀疏索引槽位的同时保住错误尾部与退出码），避免超大输出挤占上下文；
- `run_code` 依赖宿主的 PTC 运行时。缺少运行时的部署请选 `native`。工具目录可以省略程序指引，但启用的 PTC 注册表可能无法启动。
- spawn 委派行已开启子 agent 模型选择（`modelSelection: true` 与 `modelDiscovery: true`），因此设置界面的子智能体模型选择开关在本预设下生效：模型在 `subagent` 上看到 `provider` / `model` / `reasoning_effort` 参数与 `list_subagent_models` 发现工具，显式路由会按会话的允许清单校验（没有已记录的策略时退回父会话当前路由）；该行同时保留拆分前的写法 `modelSelectionSettings: true`：`devDependencies` 里钉的 SDK 只认这一个键，而本仓库运行所对的 harness checkout 已不再声明它，两代各读自己认识的键，另一个保持惰性；
- 同一组合 scope 内只允许一行委派工具开启发现：上游 `modelDiscovery` 以固定工具名在该行所合入的 scope 中注册 `list_subagent_models`，而注册表拒绝同一 scope 内同名工具的第二次注册，因此第二个开启行会让整个会话创建失败而不是多出一份能力。fork 行因此不带它（官方 Standard、PTC、Cordis 预设同样如此，且它们连路由字段也不开），组合测试按结构统计发现工具的所有者；
- `dispatch-guard` 行是调度者规则的执行期对应物。被委派的调用方调用 `ask_user_question`、`create_goal`、`update_goal`、`exit_plan_mode` 会被 `DELEGATED_CALLER` 拒绝（冻结清单上另外三个工具本部署没有挂载，保留在名单里是为了让规则在工具面变动后依然成立）；它还有在跑的子代理时，纯等待的 `bash` / `pwsh` / `win_bash` 会被 `ACTIVE_CHILD_SLEEP_FORBIDDEN` 拒绝——结束那一轮的是完成通知，不是计时器。带真实工作的复合命令与任何 `run_in_background` 调用都不拦。本行还在计划模式有效激活期间执行审批门禁：每次调用按优先级依次从至多三个 `planMode` 来源解析状态——首先是经 `agentPresets.serviceFor(agent, 'planMode')` 取得的预设隔离控制器，其次是 `agent.ctx` 上的 `planMode`，最后是本行 `ctx.get('planMode')`——并在每个来源内部计算 `pending ?? active`（先取布尔 `pending`，否则取布尔 `active`），返回第一个给出有效布尔的来源。服务缺失、抛错或状态非布尔时回退下一来源；绝不跨来源比较 `pending`，因为宿主与预设两个控制器各自持有独立的 `pendingIntents` 映射，可能同时存有冲突或过期的 pending 标记。预设来源居首是因为预设 `planning` 组隔离了 `planMode`：组外的普通 `agent.ctx` 或行上下文查到的是宿主域控制器，既收不到预设 `/plan` 与 `exit_plan_mode` 产生的 pending 意图，也可能持有自身冲突状态。有效状态为 `true` 时，只放行只读、澄清与计划评审允许清单（`run_code`、`read`、`read_image`、`grep`、`glob`、`web_search`、`web_fetch`、`skill`、`session_search`、`session_event_search`、`session_trace`、`session_event_trace`、`session_event_read`、`list_agents`、`cache_warmup_result`、`fact_register`、`dispatch_ledger`、`ask_user_question` 与 `exit_plan_mode`，可用行配置 `planReadonlyTools` 替换），以及 `command` 严格等于 `'view'` 时的 `str_replace_editor`；其余一切工具名——包括 `write`/`edit`/`apply_patch`、非 view 的 `str_replace_editor`、shell、工作树与终端工具、`subagent*`/`agents_delegate`/`team_*`/`task_board_*` 等委派或团队运行路径、`todo_write`、goal 工具、`tool_activate`、MCP、browser 与 ssh 工具，以及未知或未来新增的工具——一律以 `PLAN_APPROVAL_REQUIRED` 拒绝（被委派调用方在主控专用工具上仍优先得到 `DELEGATED_CALLER`，纯等待守卫排在计划门禁之后判定）。`run_code` 作为 PTC 外壳保持可调用，因为程序内每次 `tools.<name>` 调用都会以该工具自身名字重新进入工具管线与其守卫检查。本守卫只约束模型工具调用，不替代宿主文件系统权限或 PTC 沙箱：放行 `run_code` 外壳时内层每个工具调用仍逐一经过本守卫，且 `run_code` 与本守卫都不构成独立的安全沙箱。官方 `exit_plan_mode` 仅在 `approved: true` 时记录 pending 退出，显式 `/plan off` 记录 `pending: false` 或落盘 `active: false`，两者都不动工具清单即可解锁；被拒绝、关闭或中断的评审不改变计划状态，门禁保持关闭。本行只走 `ctx.tools.guard()` 一条接缝，工具声明面不动，按前缀计费的线路不会因为它重建缓存；任何读不到的事实一律放行（无守卫接缝、无会话血缘、无存活根集合、无子代清单，或读不到 planMode 服务或状态），因此答不出来的宿主保持 harness 原本的行为；行上的 `enabled: false` 可整体关闭；
- `skill-gate` 行（`presets/liangshen/skill-gate.mjs`）在本预设的 agent 上强制执行模型技能白名单。会话白名单是该 agent 作用域与工作区下 `ctx.skills` 里模型可调用的技能（`invocation.modelInvocable === true`），在行配置 `defaultSkillSelection: 'none'`（默认 `'auto'`）时置空。白名单为空（技能全部关闭或默认 `none`）时，`agent/created` 安装并在 `skills/change` 刷新的 `agent.ctx.tools.restrict({ deny: ['skill'] })` 把 `skill` 工具从下一步的 `ToolStep` 声明、`assembly.tools` 线协议目录与 PTC `run_code` SDK 绑定中移除；白名单非空时 `skill` 保持声明，预设作用域的 `ctx.tools.guard` 对白名单外按名加载以 `SKILL_NOT_IN_WHITELIST` 拒绝，原生调用与 `run_code` 程序内的 `tools.skill(...)` 调用一视同仁。`restrict` 只作用于 `skill` 且只在空白/非空翻转时切换；它与分页限制层取交集，因此 `tool_activate` 激活命名空间（即便是把 `skill` 分页出去的自定义 pattern）也无法重新放开被门禁拦住的技能，本行也不会驱逐已激活的命名空间。DSH 宿主没有会话级 `threadSkillIds` 字段，也没有 `ToolSearch` 工具：没有显式选择来源时，会话白名单即该 agent 启用的 `ctx.skills` 集合（`dsh-skill-explorer` 会再减去其 provider 开关存储并过滤 `<available_skills>`），而动态工具扩展走 `tool_activate` 分页，`idleReclaimSteps` 为 `0` 时在 LRU 容量内已激活命名空间集合只增不减。行配置 `enabled: false` 可整体关闭本行；
- 清单不发布 `workflow` 与 `ralph` 工具，也不再携带 workflow 引擎行；原生 `tool-cua` 在 `>=0.4.1-alpha.2` 宿主下限上直接挂载，并随展示模式切换 `exposedTool`；
- shell 挂载上游标准 Stdio 栈，POSIX 注册 `bash`，win32 注册 `pwsh`——每个宿主恰好挂一个 shell 工具，带简短功能描述标题卡片与确定性退出码；
- 文件工具继承宿主文件沙箱（不挂载裸 `dsh-fs-local`）；
- preset 与 shell 访问具有相同信任等级，安装前可自行审阅 `presets/liangshen/`；
- 插件不增加遥测。预测与增强只在使用对应 opt-in 功能时经现有 Host LLM 服务发起模型请求，不增加独立模型推理端点或凭据存储；两个模型下拉框另外经一条需要鉴权、只读的模型目录路由读取仅含 provider、模型与显示名的字段；预测候选只持久化在本浏览器本机的 `localStorage`（不跨设备同步也不与服务器同步），内容仅为候选字符串与非敏感元数据（`sessionId`、`turn`、`seq`、`signature`、`effectiveRoute` 的 provider/model 路由名、`visible`/`dismissed`/`consumed` 状态与 `updatedAt`），绝不包含 API Key、凭据或端点地址，损坏、版本不符、超额或抛错的存储会静默降级且不阻断界面； 本地候选反馈同样只存在本浏览器的 `localStorage` 键 `dsh.liangshen.prediction-feedback.v1` 下（仅 `workspace`、`sessionId`、`candidate`、`action`、`updatedAt`，不含凭据或端点，不跨设备也不与服务器同步），发送时只在匹配的当前工作区内随已鉴权预测 POST 提交且 Host 绝不落盘保存。可选的历史会话参考只在 Host 侧经 `ctx.sessionQuery.searchSessions` 按当前 `cwd` 精确过滤只读检索会话索引（绝不解析磁盘上的会话日志文件，也不激活历史 Agent），历史片段绝不返回给浏览器、不写入任何新增 endpoint，也不用于训练或微调模型权重。
- 不要在已经产生内容的会话中途切换 preset；
- 需要 DSH 0.4.1-alpha.2 或更高版本。

## 许可

插件本体 Apache-2.0（zhu1090093659）。`presets/liangshen/agent.cordis.yml` 基于 DeepSeek Harness 内置 Minimal、Standard 与 PTC preset 修改（MIT），版权与许可声明见 preset 的 `NOTICE`。
