# @linxin666/dsh-agents

[English](README.md) | 中文

DSH Web GUI 的 Agent 小队：可复用的成员定义（agent 预设、权限、模型钉住、思考档位、成员简报）由 Host 用真实 DSH 会话执行，成员与 Lead 也可以改在外部 CLI Harness 上运行；Harness 配置在本机或经 SSH 远端以持久流式会话运行 CLI agent，也可以在输入框用 `@` 直接唤醒。DSH 成员的简报进入该成员会话的系统提示词；Harness 成员的简报则作为外部 CLI 任务文本的开头。

## 功能

- **小队**是有序定义：名称、可选描述、可选钉住工作区、可选排序值，以及一份成员列表。
- **成员**是可复用定义：显示名、可选 DSH agent 预设 id、权限、模型钉住、思考档位，以及一段简短简报。
- 成员绑定的是预设 id，不是提示词。本机运行的桌面 profile 已内置 `@local/dsh-siji-research-squad`，其中的 `xundong`（寻冬）、`michun`（觅春）、`zhixia`（知夏）、`luoqiu`（落秋）就是用户已有的研究小队预设，因此第一批小队无需另写预设。
- 对 DSH 成员，简报进入**该成员会话的系统提示词**；普通会话不受影响，其它装配收到的是空段，由 Host 丢弃。经 `agents_delegate` 启动的 teammate 同时从系统提示词段与首条任务消息开头收到简报，因此后续轮次仍能读到规则。Harness 成员没有 DSH 会话：它的简报作为交给 CLI 的任务文本开头。
- 运行成员时经宿主 agent 预设注册表解析预设、经宿主网关创建会话、把会话改名为 `<小队名> / <成员名>`、钉住权限与模型路由，并记录一条运行记录。
- **Harness 配置**通过已安装的适配器（Claude Code、Codex、Kimi Code 或 Antigravity）指定外部 CLI agent 及其运行方式：命令、模型、额外参数、环境变量、工作目录、本机或 `ssh` 传输、超时与 `permissions`（`auto` 或 `manual`，默认 `auto`）。
- 绑定 Harness 的成员直接运行该 CLI，不创建 DSH 会话；每个启用的 Harness 配置同时成为一个外部子代理提供方，并带有自己的模型可调用工具。四个官方适配器以持久流式会话驱动 CLI——Kimi Code 与 Antigravity 走 ACP，Claude Code 走原生 stream-json 模式，Codex 走原生 app-server 协议——其实时记录、追加消息、取消与权限请求都送达原生 DSH UI。
- **官方按需子代理桥接**：当委派目标是本机 `claude-code` 或 `codex` 配置且同时满足 5 条门控（官方提供方 `@deepseek-ai/dsh-subagent-claude-code`（默认 `permissionMode: dontAsk`）或 `@deepseek-ai/dsh-subagent-codex`（默认 `permissionMode: never`）已注册；`executionMode` 为 `'one-shot'` 或自有适配器未安装；`transport === 'local'`；`permissions !== 'manual'`；未设置 `command`/`model`/`reasoningEffort`/`cliProfile`/`settingsPath`/`settings`/`agent`/`args`/`env` 逐次覆写），`AgentsDelegationRuntime` 直接桥接 `ctx.subagents.startActivation`（保留 `cwd` 透传以兼容阵型 worktree）。持久多轮流式交互、SSH 远程执行、人工审批与定制覆写继续由本包适配器承担。
- **团队委派**：根会话启用 Agent Teams 后，主 Agent 会拿到全部小队成员与已启用 Harness 配置的名册，并可用一次 `agents_delegate` 调用启动其中任意一个；DSH 成员成为可续跑的 Team teammate，Harness 目标保持外部一次性运行。汇报监控只覆盖已启用 Agent Teams 的根会话；未启用该模式的根会话，其子代理不会收到 Lead 摘要或证据补报消息。对 Lead 拉起的子线程（归属到其根 Lead 会话的子代理），Host 按 8 秒合批窗口把状态汇报合批成一条按 `Needs you`、`Completed`、`Running` 分组的摘要（`ci_failed` 线程也计入 `Needs you`）：若 Lead 的 `next-turn` 收件箱里还有未消费的旧摘要就原地替换，否则以 `wakeup: false` 追加进 `next-turn`，并且只在 Lead 处于 `idle` 时调用 `wake()`，绝不 steer 或打断 Lead 正在进行的回合。以 `completed` 结束的线程必须汇报三段证据——跑了什么、显示了什么、哪些没验证（接受英文或中文标签；明确写 `none`/`无` 也算已说明未验证项）；缺项由 Host 经 `subagents.sendMessage`（兜底为子会话 `followup`）打回原线程补证据（每个运行周期最多一次），重报后仍缺证据则在摘要里标注 `evidence missing`。子线程提问会使其进入 `needs_you` 并生成统一 Ask（`askId`、`version`、`source`、`questions`）；回环路由 `GET /dsh-agents/api/asks` 与 `POST /dsh-agents/api/asks/answer` 可列出并作答（也可作答经 `LeadReportMonitor.openAsk`/`ask` 打开的 Host 侧确认 Ask，供后续简报确认或超预算询问复用）：过期 `askId`、过期 `version` 或重复作答返回 HTTP 409，非法选项返回 HTTP 400，同时本机 UI 应答链照常并行竞争，先结算者生效。
- **待答确认**：侧边栏「智能体」页面顶部会列出当前未回答的 Unified Ask（阵型简报确认、预算超支询问与子线程提问），可直接点选选项或填写自定义意见后提交；提交成功或该确认已在别处处理时列表自动刷新，没有待答确认时不显示该区域。
- **@ 唤醒**：在 DSH 会话输入框输入 `@` 会出现「智能体」分组，列出所有小队成员与已启用的 Harness 配置；选中或输入 `@名称` 后接任务并回车即可唤醒对应成员：DSH 成员新建并打开会话，Harness 成员与 Harness 配置在当前会话的活动面板中显示实时记录。

## 基于原生 Agent Teams 运行期的整队运行

协作归部署自带的 Agent Teams 运行期：base bundle 的 `agent-team` 与 `tool-agent-team` 两行提供 `agentTeams` 服务、`team_task_*` 共享任务板、`team:policy` 提示词段与 `agentTeam` 会话投影，本包一个都不挂载。它在这层运行期之上贡献小队定义账本、面板、成员运行、整队编排与团队委派——`team:squad` 名册上下文、让原生任务板从 Lead 第一轮起就可用的 Team 模式开关，以及用一次调用启动任意小队成员或 Harness 配置的 `agents_delegate` 工具。

### 启动顺序

- 整队运行是小队页上的一个动作：可选目标加可选 Lead 运行方式。目标随运行请求上送；Lead 运行方式是小队自己的字段——DSH 预设（`TeamDefinition.leadPreset`）或 Harness 配置（`TeamDefinition.leadHarness`），两者互斥且持久保存，因此这次选择跨过这次请求、跨过页面刷新、也跨过下一台设备，而不是随一次运行消失。
- Lead 预设选择器只提供 `GET /state` 在 `presets` 里报出的 id，注册表标记为不可用的预设不会出现。部署没有预设注册表、或注册表出错时该字段整体缺省；注册表里没有一个可用预设时同样缺省。页面改为陈述小队自己钉住的值，而不是给一个空列表。
- DSH Lead 的启动顺序就是契约：先校验小队钉住的工作区，再在任何会话存在之前向注册表解析 Lead 预设，把会话改名为 `<小队名> / Lead`，并在首条消息入队之前写入整队运行记录，因此 Lead 的第一次装配就知道自己带的是哪支小队。
- Harness Lead 走另一条分支：先校验 Harness 配置存在且已启用，并在任何会话存在之前把运行记录写成带 `harness` 而没有 `sessionId` 的整队运行；提示词由小队名、目标、名册（成员运行时与完整简报）以及「外部 CLI 没有 DSH 子代理与任务板工具、直接用自己的工具完成目标」的说明组成，可再附上 `firstMessage`。适配器声明持久流式协议时打开带 `runId` 的持久会话并异步跑首轮，否则回落一次性运行器；首轮结算时运行记录结算为 `settled` 或 `failed`。

### Lead 的 Team 模式

- 原生服务给每个新根会话的默认都是关闭 Team 模式，除非部署自己把 `defaultEnabled` 打开；没有它的 Lead 开局既没有任务板也没有团队策略。本包不对这个默认值做任何假设。
- 开关在整队运行记录落盘之后、Lead 首条消息入队之前执行：本包查出 Lead 的实时 Agent 并调用 `agentTeams.setEnabled(agent, true)`。这个时机是契约而不是偏好——宿主是在会话创建过程**内部**发出 `agent/created` 的，那时本包还没有任何记录可以与它匹配，因此靠 announce 判断永远看不到刚启动的这次运行。
- `agent/created` 监听保留为兜底：给之后才被 announce 的 Lead（例如恢复的会话，或宿主再次 announce）。两条路径走同一个开关，且只作用于根会话——header 里没有父会话的那个——且该会话被账本记录为整队 Lead；普通会话永不命中，teammate 也永远不是根会话，因此用户自己开的会话的 Team 模式不受影响。
- 部署没有 `agentTeams` 服务时，账本、面板、成员运行与名册上下文照旧，只缺这一个自动开关；告警会点名哪个 Lead 在没有原生任务板的情况下开局。
- Team 模式只作用于 DSH Lead。Harness Lead 在 DSH 之外运行，没有原生任务板，也不调用 DSH 成员；小队名册在它的首轮提示词里作为上下文出现。

### Lead 拿到的信息

- 名册与目标以 `team:squad` 系统提示词 **context**（不是 section）送达 Lead，因此登记了 `complete` 段的成员预设也无法把它们丢掉。本包按 order 125 注册它，位置在 subagent 委派上下文之后、harness 源段之前，这个位置由本包自持，而不是到宿主的中央表里读。
- 每个成员一行：名称、预设、写明「继承自 Lead」的权限、模型，以及成员完整简报。简报整段留在 Lead 上下文，绝不压缩成摘要，让原生兜底能原样开启该成员的 spawn 提示词。
- Harness 成员那一行带的是 Harness 名称、适配器标签与可调用的 Harness 工具，而不是预设、权限与模型；当 `agents_delegate` 不可用时，同一段上下文要求 Lead 直接调用该工具时把 `description` 设为成员名，并让 `prompt` 以成员简报原文开场、随后接具体任务。
- 它要求每个成员在 `agents_delegate` 可见时都使用该工具：`target` 是行上列出的成员句柄，`prompt` 是具体任务，预设或 Harness、模型钉住与完整简报都由 Host 施加，并为每个 DSH teammate 会话登记成员简报段绑定。直接用 `subagent` 或按配置 Harness 工具启动小队成员仅限 `agents_delegate` 不可用的部署，因为这些路径绕过 Host 绑定。
- 仅为原生兜底时，同一段上下文写明派出契约：`description` 是上面列出的成员名本身，并成为该 teammate 的 label；`agent_preset` 是成员预设 id（与模型参数一样，只有本部署提供可选预设列表时才会出现）；`provider`、`model`、`reasoning_effort` 承载模型钉住；`prompt` 以成员简报原文开场。本部署兑现不了的钉住（包括不显示 `agent_preset` 的情形）要在 Lead 的回复里说明，而不是悄悄丢掉。
- 它还写明任务板契约：一个工作项一块共享任务，依赖用 `blockedBy`，每个 teammate 认领并完成自己那块，`send_message` 引导运行中的 teammate，`wait_agent` 收取结果。

### 权限只能继承

- teammate 的权限在委派那一刻从父会话捕获，原生 subagent 工具根本没有 permission 参数。因此成员声明的权限在整队运行里只是名册上的一句话，不是本包能落到 teammate 上的钉住：Lead 自己必须拥有成员需要的一切权限。
- 成员运行是另一条路径——那个会话由本包创建，因此在首条消息之前经宿主命令派发器施加钉住的权限；被拒绝时该次运行以 `session-pin-failed` 失败。

### 从已启用 Team 的会话委派

- 只要有存活的**根会话**开启 Team 模式，`team:squad` 就渲染通用 Team 名册：全部小队及其成员，加上每个未绑定小队成员的已启用 Harness 配置。小队 Lead 保留自己的运行名册与目标；teammate 与未开 Team 模式的会话没有通用名册。
- 名册每一行给出一个精确的 `target` 字符串——唯一的成员名或 id、限定形式的 `<小队> / <成员>`（重名时用 id 限定），或 `harness:<id>`——运行时钉住，以及有界的一行简报摘要（160 字符）。完整简报由 `agents_delegate` 施加，主 Agent 无需抄写。
- `agents_delegate({ target, prompt, name?, description? })` 用部署自己的 `spawn` 子代理提供方启动目标，并立即返回 `{ kind: 'activation', name }`。对 DSH 成员，宿主先预留子会话 id，在激活前把它绑定到小队与成员，再向注册表解析钉住的预设，把模型钉住与思考档位映射到 `agentOptions`，用成员简报原文加具体任务作为首条任务消息，并启动一个新的可续跑 teammate：`list_agents`、`send_message` 与 Team 任务归属都能用返回的名字。该绑定让后续轮次在同一 Host 进程内继续从系统提示词收到简报。
- Harness 成员或独立 Harness 配置先校验已启用且适配器已安装；宿主用现有 Harness 提供方启动，让成员简报作为 CLI 提示词开头，并保留相同的工具上下文标记以呈现实时进度。该激活是外部一次性运行：会返回结果，但绝不出现在 `list_agents`，不接受 `send_message`，也不能拥有 Team 任务。
- 拒绝会抛出一个具名错误且不启动任何东西：未知或歧义目标、缺失或禁用的 Harness、未安装的适配器、不可用的模型钉住、未知或损坏的预设，或部署没有可用的 `spawn` 提供方。`agents_delegate` 不施加权限钉住：teammate 与原生 subagent 面一样继承父会话权限。
- 该工具与其它小队工具一样全局注册，在 Team 模式之外也可作为普通委派使用；只有名册上下文受 Team 模式门控。通用名册每次装配都从实时账本与 Harness 配置读取，因此修改下一轮即生效、无需重启，关闭 Team 模式即撤下。

### 成员简报

- `dsh-agents:member-brief` 段在装配时刻按独立成员运行会话或 Host 绑定的委托 teammate 从账本取出成员简报，因此改过的简报下一轮即生效。它只对这些会话生效，其它会话一律为空段，由 Host 丢弃。
- 经 `agents_delegate` 启动的 teammate 会收到两路简报：宿主把简报原文拼在首条任务消息前面，并绑定预留的子会话，使 `dsh-agents:member-brief` 段在该 Host 进程内的每次装配都渲染成员当前简报，包括首次激活结算后的后续轮次。宿主只在激活本身失败、尚无子会话存在时撤销预留。经原生 `subagent` 工具启动的 teammate 没有 Host 绑定，依赖队长从名册把完整简报抄进提示词；这条路径只是 `agents_delegate` 不可用时的兜底。小队 Lead 名册为兜底保留完整简报，通用 Team 名册只带有界摘要。

### 实时队伍视图

- 页面从共享的客户端会话仓库读取宿主的 `subagentCatalog` 投影：Lead 会话的每个直接子会话，形状为 `{ id, createdAt, mode, label?, name? }`。该投影属于部署自己的 subagent 运行期，读取它既不花请求也不轮询。
- 目录已发布却还没有任何一行时读作 pending——Lead 还没派出任何人；部署没有会话目录时读作 unavailable。两种情况都不轮询。
- Lead 行由小队自己的 `leadPreset` 或 `leadHarness` 渲染，因为目录只描述子会话。成员行按 label 与目录 join，这也是名册要求 Lead 把 `description` 设成成员名的原因；对不上任何定义的行走自己的 label 并把各项钉住读作继承，绑定 Harness 的成员行显示其 Harness 名称而不是 DSH 预设、权限与模型。
- 最新整队运行由 Harness 担任 Lead 时没有 DSH 会话或 `subagentCatalog`；该节陈述 Lead 正由哪个外部 Harness 运行，实时记录在运行记录里按 `runId` 展开。
- 一行的状态优先取宿主上报的 `running`，会话仓库没有上报时改用它被启动的方式：`one-shot`、`continuable`、`external`、`unknown`。`agentTeam` 投影不是成员来源——它只装保存下来的 Team 模式与任务板，wire 形状里没有成员行。`external` 子会话在本 Host 之外运行，因此它的行完全不提供会话动作；其余行保留动作，只有部署没有导航时才置灰并写明理由。
- **小队现场**右侧栏页签同样订阅当前会话的 `subagentCatalog`：没有小队整队运行时，只要当前对话有子代理（含已加载的嵌套子代理，按先序遍历并防环），就展示子代理列表——运行中的排在「正在发生」并显示已运行时长（优先取当前回合起点），其余子代理直接列出，外部子代理不可点开；子代理卡片与小队成员一样使用宠物头像（无可用宠物时显示描边机器人图标兜底），点击非外部子代理行在右栏面板内打开实时过程详情（通过官方会话服务按父子地址订阅会话事件，展示剥离协议头后的任务指令、阶段进展与实时流式回复文本，工具调用仅汇总在当前动作标题中，返回列表即释放订阅），详情内保留「打开完整会话」按钮。子代理卡片在模式与已运行时长之外，直接给出驱动该子代理的模型（按 Host 模型目录解析显示名，缺省回退模型 id）、推理等级（未记录时写明「推理默认」）与上下文占用（来自 `contextPressure` 投影的百分比、占用条与约数，缺容量时只给已用约数，尚未上报时显示「上下文 --」），详情页头部同步展示同一组事实；外部子代理没有会话投影时不显示这组事实。已有小队运行时，未被小队成员覆盖的子代理以小队外的子代理区块附在总览下方，按会话 id 去重。目录投影尚未加载，或任一可达子代理的 `modelSelection`/`contextPressure` 投影尚未到位时，先订阅再请求一次 `refreshProjections`（根会话与可达子代理去重请求、单次订阅上限 32 个，失败静默保留本地订阅）。
- **子代理启动自动打开**：当前屏幕正在查看某会话且其中子代理进入运行态（新子代理启动，或可续接子代理开始新回合）时，若右侧栏未展开或当前未显示「小队现场」，自动打开或聚焦该会话已有的「小队现场」页签并展开右栏；已经显示时不重复打开或抢焦点，切会话、初次加载以及冷目录补载的既有运行子代理只记录基线不弹窗，延迟打开前会复查配置、会话与子代理仍在运行。开关在「Web 扩展 → Web 插件」的「智能体小队」卡片上（`autoOpenTeamLive`，默认 `true`）。

### 会话入口与运行记录

- 会话入口（成员卡、实时名册行、运行记录行）把 GUI 的会话导航（`uiWorkspace`）与共享会话目录（`sessions`）当作**其他插件的可选面实时解析**，而不是在页面挂载时探测一次：部署没有导航时（`external` 子会话除外）会话入口仍然可见、置灰并写明原因；工作区插件或会话控制器后挂载时它自行启用，卸载后重新置灰。从未运行过的成员不出现该动作。
- 运行记录同时覆盖两类：带 Lead 会话与目标的整队运行，以及带成员名与「打开会话」动作的成员运行；最新在前，上限是 Host 保留的 200 条。Harness 运行记录（含 Harness Lead 的整队运行）携带 Harness 配置 id 而没有会话 id，因此它的行带 Harness 徽标、写出 Harness 名称，不提供打开会话动作，并在会话存活期间按 `runId` 匹配显示其实时记录。
- 页面把每一种失败变成一句话：传输层失败读作 not-mounted、unauthorized、forbidden、timeout、unreachable 或 unexpected；Host 拒绝在 unknown-preset、no-workspace、squad-missing、lead-create-failed、lead-prepare-failed、ledger-unavailable 上保留自己的类别；其余 code 一律读作普通拒绝，引用 Host 那句有界原文。
- DSH 会话运行的结算不在此处观察：已启动的会话运行保持 `running`，直到后续里程碑接管其结果。Harness 成员运行在首轮结算时结算为 `settled` 或 `failed`，而其持久会话仍保持打开，供追加消息、取消与权限审批使用；后续轮次不记录为新的账本运行。旧一次性兜底路径在 CLI 退出时结算。

## 模型可调用工具面

每个会话都拿到 host 半区提供的十六个小队工具：只读配置目录、十个定义管理与独立运行工具、`agents_delegate`，以及四个阵型工具。它们在进程内直接调用 `AgentsHostService`：不新增路由、不发 HTTP 请求、不复制业务校验，因此一次工具调用与浏览器页面走的是同一个账本、同一套规则。每个启用的 Harness 配置另加一个自己的委派工具（见 CLI Harness）。

| 工具 | 参数 | 成功值 |
| --- | --- | --- |
| `squads_catalog` | `{}` | `{ ok: true, presets, models, workspaces, harnesses, permissions, formations }`——只列当前可用项，Harness 仅含已启用配置，`formations` 列出四种阵型预设 |
| `squads_list` | `{}` | `{ ok: true, squads }`——每个小队及其成员数与精简成员名册 |
| `squads_read` | `{ squadId }` | `{ ok: true, squad }`——完整定义，含成员简报与时间戳 |
| `squads_create` | `{ name, description?, workspaceId?, leadPreset?, leadHarness?, members? }` | `{ ok: true, squad }` |
| `squads_update` | `{ squadId, name?, description?, workspaceId?, leadPreset?, leadHarness? }` | `{ ok: true, squad }` |
| `squads_delete` | `{ squadId, confirm: true }` | `{ ok: true, deleted: { id, name } }` |
| `squad_member_add` | `{ squadId, name, preset?, permission?, model?, reasoningEffort?, brief? }` | `{ ok: true, squad, member }` |
| `squad_member_update` | `{ squadId, memberId, name?, preset?, permission?, model?, reasoningEffort?, brief? }` | `{ ok: true, squad, member }` |
| `squad_member_remove` | `{ squadId, memberId, confirm: true }` | `{ ok: true, deleted: { id, name, squadId } }` |
| `squads_run_member` | `{ squadId, memberId, firstMessage? }` | `{ ok: true, run }` |
| `squads_run_squad` | `{ squadId, goal? }` | `{ ok: true, run }` |
| `agents_delegate` | `{ target, prompt, name?, description? }` | `{ kind: 'activation', name }`——把小队成员或 Harness 启动为调用会话的 teammate |
| `squad_formation_plan` | `{ formation, task, squadId?, candidates?, objectives?, budgetCny?, budgetTokens?, confirmBriefing?, cwd?, ... }` | `{ ok: true, operation, briefing, askId? }`——记录阵型运行、物化私有技能，默认向人打开简报确认 Unified Ask |
| `squad_formation_status` | `{ operationId? }` | `{ ok: true, operation }` 或 `{ ok: true, presets, operations }`——读取当前阶段、预算消耗、步骤、教训与 Ask id |
| `squad_formation_step` | `{ operationId, action?, slotKeys?, reports?, text?, target?, lost? }` | `{ ok: true, operation, action, message, ... }`——门控认领槽位、登记报告与教训，或暂停、恢复与结束 |
| `squad_formation_debrief` | `{ operationId, signoff? }` | `{ ok: true, operation, won, text, runs, lessonsAdded }`——在宿主上实跑测试 objectives 判定胜负并记录失败教训 |

### 阵型编队运行

阵型运行通过官方 Agent Teams 运行期与四个 `squad_formation_*` 工具协调 Lead 与小队：本包在宿主侧记录计划与步骤门禁，Lead 仍用 `agents_delegate` 启动真实 DSH teammate（官方子代理，支持 `send_message` 与共享任务板）。阵型状态存放在独立的 `formation-operations.json` 账本，不写进小队 `ledger.json`，小队与成员定义的存储格式保持不变。

- **四种阵型预设**：`relay` 每次只让一名工程师上场，交接后先经审查再继续下一位；`pincer` 按互不重叠的分区（`areas`，或候选自带 `area`，或 objectives 中不同的 `dir`）给每位工程师分配一块区域并行推进，最后统一审查；`race` 把同一个任务同时交给多个尝试，各自在独立的同级 git worktree 路径和 `formation/<op>/<slotKey>` 分支里完成，由 reviewer 比较各分支选出最优；`cover` 严格交替一步工程师工作与一步审查，绝不连续两步不审查。
- **默认异构 reviewer**：未指定 `reviewerTarget` 时，规划器为 reviewer 选择与首个 engineer 不同 agent 的候选——不同的 Harness 适配器、Harness agent 对 DSH 会话，或与首个工程师不同的 DSH 模型/预设钉住——优先选尚未占用的候选。显式指定 `reviewerTarget` 时尊重指定值；若候选池只有一种 agent，规划器回落到其他成员（单人池则回落首个工程师本人），并如实输出 `reviewerHeterogeneous: false` 与 `reviewerSeparateMember`，不虚报异构。
- **人确认简报**：`confirmBriefing` 默认为 `true`。运行初始处于 `phase: 'briefing'`，宿主在 `LeadReportMonitor` 上打开 Unified Ask（由 `GET /dsh-agents/api/asks` 与 `POST /dsh-agents/api/asks/answer` 提供，带 `askId` + `version` 校验）。简报确认前只有指定的 `scoutTarget` 斥候槽位可认领，工程师认领一律以 `formation-gate` 拒绝，直到人选择 `Go`（或附自定义意见批准）或 `End operation`。人答 `Go` 后进入 `battle` 阶段并向 Lead 会话发送 Host 消息；显式传 `confirmBriefing: false` 才会在创建时免除确认。
- **测试 objectives 决定胜负**：`squad_formation_debrief` 在宿主上通过 shell 在 `<workspaceRoot>/<dir>` 下真实执行每条 objective `command`。启动任何进程前会先校验并解析所有 objective `dir`（含 `realpath` 符号链接检查），遇到绝对路径、`..` 段或符号链接逃逸一律以 `objective-outside-workspace` 拒绝。只有全部 objectives 退出码为 0 才算胜——有 objectives 时传 `signoff: true` 也不能替代绿灯测试——或在未设置 objectives 时由 `signoff: true` 审查签核判胜。失败的 debrief 保持运行处于 active，返回有界失败输出尾部（每条命令末尾 8 KiB）与退出码，把失败与报告自动沉淀为教训，并把近期教训带进同一小队后续简报。达到 `timeoutMs`（默认 120 秒，范围 1-600 秒）后，宿主在 POSIX 上终止进程组，在 Windows 上请求终止整棵命令进程树。
- **经 dsh-usage 预算暂停**：`budgetCny` 和/或 `budgetTokens` 通过可选的 Cordis 服务 `dshUsage` 计量（`spendSince(createdAt)` 加推送回调 `onSpend`，不跑轮询计时器）。超过预算上限立即暂停（`paused: true`、`pauseReason: 'budget'`），`start` 认领与 `resume` 都以 `formation-paused` 拒绝，并向人打开带 `Raise budget` 与 `End operation` 选项（支持自定义文本）的预算 Unified Ask。`Raise budget` 把超出的额度翻倍——或采用自定义文本中高于当前消耗的总额度——`End operation` 则关闭运行；两者都会把决定以非打断 Host 消息发给 Lead（`next-turn` 消息，仅在空闲时唤醒），绝不模拟终端打字。未挂载或暂停 `dsh-usage` 时如实报告未计量（`budgetUnmeasurable: true`，省略 `budgetSpentCny`），绝不伪造为 0。
- **不遮蔽他人的私有技能**：每次运行把内置 `formation-<kind>` 阵型技能（以及可选的自定义 `skills`）物化到 `$DSH_HOME/dsh-agents/private-skills/<name>/SKILL.md`，绝不写入 `~/.agents/skills`、`$DSH_HOME/skills`、工作区 `.agents/skills` 或 `.dsh/skills` 以及各 CLI 的技能目录，并拒绝从私有根经符号链接逃逸。技能只注册到用 `createScope` 为该 Lead `Agent` 创建的 `ctx.skills` 作用域层，绝不进入全局技能层：其它会话看不到它们，同名技能（例如某个 agent 自己的 `swarm`）保持原样；运行结束或插件卸载时移除作用域注册。

小队页头部的「对话生成配置」按钮通过 `POST /dsh-agents/api/squad/design` 创建一个带本地化标题的普通聊天，并排队发送一份分步骤的引导消息；它不写小队账本、不创建运行记录，也不启动任何成员。按钮只负责把需求澄清带进对话，真正的配置由对话助手在用户确认后通过已有的 `squads_*` 工具保存。引导要求助手先读取 `squads_catalog` 与 `squads_list`，再询问用途、工作区和分工；不确定的字段继承宿主默认，评审类职责优先建议只读权限、实现类才建议工作区写权限，且不得擅自建议完全访问或虚构选项。写入前必须展示小队名称、用途、工作区、Lead 运行方式与每位成员的角色、运行时、约束和简报，得到明确确认后才允许创建或修改；保存后只报告已保存的内容，不自动试运行，也不改动 Harness 配置。

两个运行工具走的是页面自己用的那两个方法——`AgentsHostService.run` 与 `AgentsHostService.runSquad`——所以启动顺序、fail-closed 的钉住行为和运行记录同样归页面所有。`squads_run_squad` 只收一个目标：DSH Lead 经 `team:squad` 系统提示词 context 收到目标，绝不塞进首条用户消息；Harness Lead 的目标与名册直接写进它的首轮提示词。`squads_run_member` 作用在 Harness 成员上时记录并启动一次 CLI 运行，而不是创建一个 DSH 会话。`agents_delegate` 从实时账本与 Harness 配置解析目标并经原生 subagent 运行期启动：它自己施加成员简报、预设与模型钉住，因此在 Team 模式下是首选路径；`squads_run_member` 仍是独立会话路径。

### 门控与公告

- 工具跟随 `enabled` 全局注册，与任务看板同一形态：整个宿主注册一次，关掉设置即撤销。它们不是只装进整队运行开启的那些会话。
- 另有一段独立的 `plugin:agents` 系统提示词段负责公告，order 取家族段位表里的 220，由本插件设置卡上的 `announceToAgent` 开关控制（默认 `false`，volatile，无需重启）。公告文案经家族的 `visibleToolText` 生成，只列当前对该装配作用域真实可见的工具名：关掉设置，或在该作用域里限制掉某个工具，公告随之消失。

### 破坏性调用与局部合并

- `squads_delete` 与 `squad_member_remove` 必须 `confirm: true`。其它取值在触碰账本之前就返回 `{ ok: false, code: 'invalid-request' }`；成功值带上被删对象的名字，调用方因此能说清自己删了什么。
- `squads_update` 与 `squad_member_update` 是局部合并：省略的字段保留现值，空串清除该可选字段，`name` 不接受空串。只改一个字段时不必重述其余字段。

### 与任务板工具的区别

这十六个是跨会话工具，因此每个会话都看得到，也都不需要 Team 模式。`agents_delegate` 不开 Team 模式也能作为普通委派使用；只对启用了 Team 的根会话或小队 Lead 出现的，是列出其目标的 `team:squad` 名册。任务板工具——`team_task_create`、`team_task_list`、`team_task_get` 与 `team_task_update`——属于部署自己的 Agent Teams 行，由原生 Team 模式圈定作用范围——本包为整队 Lead 打开它，用户也可以在任何根会话手动启用——那一块共享任务板也来自那里。`send_message`、`wait_agent`、`interrupt_agent` 是宿主自己的子代理协调工具。本包一个都不挂载、不替换任何工具，也不关闭任何原生工具：普通会话的原生子代理面原样保留，启用 Team 的会话拿到 Team 模式解锁的那块任务板。

### 失败面

定义管理与独立运行工具的领域拒绝是返回值，不是抛异常：`{ ok: false, code, message }`，`code` 取自本包既有的错误码——参数非法是 `invalid-request`，其余如 `team-not-found`、`member-not-found`、`preset-registry-unavailable`、`preset-unknown`、`preset-unavailable`、`workspace-unavailable`、`workspace-unknown`、`ledger-corrupt`、`harness-not-found`、`harness-disabled`、`harness-adapter-unavailable`、`harness-probe-failed`、`harness-start-failed`、`harness-ssh-unavailable`、`harness-ssh-host-unknown`。`agents_delegate` 改走原生委派工具的约定：拒绝——未知或歧义目标、缺失或禁用的 Harness、未安装的适配器、不可用的预设或模型钉住，或没有可用的 `spawn` 提供方——抛出一个有界错误且不启动任何东西。工具面不新增这些之外自己的错误码。

## CLI Harness

Harness 配置把任务委派给安装在本机或可经 `dsh-ssh` 到达的外部 CLI agent。配置本身、适配器与由配置生成的子代理提供方都归本包所有；每个适配器都是独立的 host-only 子插件。

### Harness 配置

- 一份配置包含 `id`（不超过 48 个小写字符、匹配 `/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/` 的小写 slug）、`name`、`adapter`、可选的 `description`、`enabled`、可选的 `command`、`model`、可选的 Profile 与模型层字段（`reasoningEffort`、`cliProfile`、`settingsPath`、内联 `settings` JSON 对象、`appDataDir`、`agent`、`sessionMode`、`authMethod`）、`args`（字符串数组）、`env`（字符串映射）、`cwd`、`transport`（`local` 或 `ssh`）、可选的 `sshHost`、取值在 1000 到 86400000 之间可选的 `timeoutMs`、可选的 `permissions`（`auto` 或 `manual`，默认 `auto`），以及由宿主铸造的 `createdAt` 与 `updatedAt`。
- 草稿带 `id` 时该 id 保持固定：id 未被占用时以它创建配置，已被占用时更新该现有配置；创建时不带 `id` 则从名称派生。面向模型的工具名是 `subagent_` 加把 id 中的 `-` 换成 `_` 的结果（例如 `subagent_claude_code`）；派生名属于保留的内置工具名——`subagent`、`subagent_fork`、`list_subagent_models`、`send_message`、`wait_agent` 或 `interrupt_agent`——的 id 会被拒绝。
- `ssh` 配置必须指定一个 `dsh-ssh` 主机别名。`dsh-ssh` 在场时别名在保存时校验，未知别名返回 `harness-ssh-host-unknown`；没有 `dsh-ssh` 时配置仍可保存，运行时返回 `harness-ssh-unavailable`。一次性 `ssh` 运行器在数字 `pid` 文件旁的 `pid.start` 侧车文件记录进程启动标识，并在判活或发取消/超时信号前核对，PID 被其他进程复用时判为 lost 且绝不发信号；只有目标确为进程组组长时才按进程组发信号。
- `dsh-agents` 行发布适配器子插件注册所用的 `agentsHarness` cordis 服务。已启用且适配器已安装的配置注册一个名为 `agents-harness:<id>` 的 DSH 子代理提供方与一个模型可调用工具；停用的配置或适配器包未挂载的配置两者都不注册。
- 提供方声明不支持 agent 选项、agent 预设、输出 schema 与深度限制，且 `inheritsParentContext` 为 false。当适配器声明了持久流式协议且传输支持时，一次运行会打开持久会话：每个会话一个进程，把助手文本、思考与工具更新以及状态和错误条目流式写入有界记录，一轮结算后回到 `idle` 并接受追加消息，取消时中止当前轮次而不关闭会话，关闭时结束进程。工具参数为 `description`（必填，简短显示标签）、`prompt`（必填，完整任务文本，最多 32000 字符）与可选的 `name`，启动后立即返回 `{ kind: 'activation', name }`，CLI 在后台运行。DSH 的 `subagent_<id>` 激活仍在首轮结算时向 DSH 交付唯一一份最终 `SubagentResult`；底层会话保持打开，供实时 UI 追加消息、取消与权限审批。未声明 `protocol` 的适配器，或 `dsh-ssh` 面缺少 `openChannel` 的 `ssh` 配置，回落到一次性运行器：它只接受文本提示词、不接收后续消息，并在 CLI 退出时交付结果。
- 面向同类宿主插件（如 `dsh-ssh`）的可选宿主内部服务 `agentsHarnessNative`（`apiVersion: 1`，在 `src/host/remote-harness.ts`）：成员为 `available()`、`catalog()`、`options(target, probe?)` 与 `launch(target)`。`target` 携带 `sshHost`（`dsh-ssh` 别名）、绝对 POSIX `cwd` 与 `source`（`{ kind: 'adapter', adapter }` 或 `{ kind: 'profile', profileId }`），外加可选的 `model`、`reasoningEffort`、`permissions`、`sessionMode`（仅 ACP 适配器接受非空值）。它不落盘新配置，而是把已注册流式适配器或已启用保存配置组装成 `transport: 'ssh'` 的 `HarnessProfile` 并经 `gateHarnessDraft` 校验（复用同一 `sshHost` 的保存配置时保留其 `command`、`settingsPath`、`appDataDir` 与 `env`（含其为本机配置的 `PATH` 覆盖）；跨主机复用时剔除 `settingsPath`、`appDataDir`、`PATH` 以及 `HOME`、`CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`XDG_*`、`NODE_OPTIONS` 等本机路径型环境变量，`command` 仅在不包含 `/` 或 `\` 路径分隔符时继承裸命令名（否则回落适配器默认命令），保留内联 `settings`、其余非路径 `env`、`args` 与 `agent` 等逻辑参数。`NativeAgentMirror` 对 `transport: 'ssh'` 且 `cwd` 以 `/` 开头的配置直接采用该绝对 POSIX 路径作为本地镜像会话 header 的 `cwd`，使本机日志与远端 `cd` 目录在任意宿主操作系统上保持一致）。`launch` 用 `NativeAgentMirror` 在本机打开原生镜像会话并投递 `firstMessage`（投递失败调用 `discard` 回滚镜像），返回 `{ sessionId }`。

### 适配器

四个 host-only 子插件包各自通过 `agentsHarness` 注册一个 CLI 适配器；每个都是独立 cordis bundle，只有一行 host 半区，没有浏览器半区，也没有自己的 HTTP 路由。

- [dsh-agents-claude-code](../dsh-agents-claude-code/README.zh.md)：Claude Code CLI 的 `claude-code` 适配器。
- [dsh-agents-codex](../dsh-agents-codex/README.zh.md)：OpenAI Codex CLI 的 `codex` 适配器。
- [dsh-agents-kimi-code](../dsh-agents-kimi-code/README.zh.md)：Kimi Code CLI 的 `kimi-code` 适配器。
- [dsh-agents-antigravity](../dsh-agents-antigravity/README.zh.md)：Antigravity headless CLI 的 `antigravity` 适配器。

命令行、提示词传输、输出解析、版本探测以及是否通过 `protocol: { kind, launch(profile) }` 声明持久流式协议都归各适配器包所有；版本探测超时为 15 秒，探测失败返回 `harness-probe-failed`。Kimi Code 与 Antigravity 声明 `acp`（`kimi acp` / `agy acp`，NDJSON stdio 上的 JSON-RPC 2.0）；Claude Code 声明 `claude-stream-json`（`claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages`）；Codex 声明 `codex-app-server`（`codex app-server`）。Claude 与 Codex 走 ACP 需要第三方适配器，因此官方二进制改用各自的原生流式协议。适配器的一次性调用仍保留给兜底路径。适配器遵循各供应商当前文档。适配器同时以独立包和全家桶聚合行安装时是幂等的：已注册的适配器 id 会被跳过，而不是让该行失败；同一适配器包的两行并存时，持有注册的一行卸载后，存活的一行会自动接管注册。

### 权限审批

- `permissions` 在配置上可选（`auto` 或 `manual`，默认 `auto`），在 `protocol.ts` 校验、持久化进 `harnesses.json`，并可在 Harness 面板表单中编辑。
- `auto` 自动应答 CLI 的权限请求，保留此前无人值守的全权限行为：ACP 优先选一次性的 `allow_once`，其次 `allow_always`，遇到选择题（同一 allow 类型有多个选项）时停在会话上等人工选择而不是猜测；Claude 以 `--dangerously-skip-permissions` 启动；Codex 以 `approvalPolicy: 'never'` 与 `sandbox: 'danger-full-access'` 启动。一次性回退在 Claude Code、Codex 与 Antigravity 适配器上会拒绝 `manual` 配置，而不是绕过权限。
- `manual` 把请求停在会话上（`status: waiting-permission`）并送到实时 UI：ACP 按 agent 发来的选项原样提供；Claude 的 `can_use_tool` 提供 allow/deny；Codex 的命令与文件修改审批提供 `accept`、`acceptForSession`、`decline` 与 `cancel`。Claude 手动模式以 `--permission-prompt-tool=stdio --permission-mode default` 启动；Codex 手动模式使用 `approvalPolicy: 'on-request'` 与 `sandbox: 'workspace-write'`。
- 并发的权限请求会排队逐个显示，每个回答只结算对应的请求 id。没有活动轮次时到达的请求会被拒绝，未知的请求 id 或选项 id 返回 `harness-permission-unknown`。

### 持久会话

- 每个会话拥有一个 CLI 进程。驱动经 stdio 说适配器的流式协议：Kimi Code 与 Antigravity 使用 NDJSON 上的 ACP JSON-RPC 2.0，Claude Code 使用 stream-json 模式，Codex 使用 app-server JSON-RPC 协议。
- 一轮会把助手文本块、思考块、工具调用与更新，以及状态或错误条目流式写入有界记录：最多 300 条，每条最多 32000 字符。一轮结算后会话回到 `idle` 并接受追加消息；取消中止当前轮次而不关闭会话；关闭结束进程。
- 模型、思考档位与会话模式钉住以及空闲时实时配置：Claude 启动传 `--model`、`--effort` 与 `--agent`，运行中经 `set_model` 与 `apply_flag_settings`（`effortLevel`）实时切换。Codex 在 `thread/start` 传 `model` 与 `config.model_reasoning_effort`，每轮 `turn/start` 携带 `model`/`effort`，并按需懒加载 `model/list`。ACP 按 `model` -> `thought_level` -> `mode` 顺序应用 `configOptions`，切模型后用刷新后的选项校验思考档位，未列出的值在本地拒绝。ACP `session/new` 返回 `-32000` / `Authentication required` 时自动按候选尝试非交互 `authenticate`（`profile.authMethod`、缓存可用方法、`gemini-api-key`、其余非终端方法），30 秒预算耗尽才报出可操作错误。`POST /dsh-agents/api/harness/options` 不发任何模型 prompt 即可探测模型、思考档位、模式、Agent、`authMethods`、Codex `cliProfiles`（来自 `<CODEX_HOME>/*.config.toml`）、`settingsFiles`、Antigravity `appDataDirs`、包装器命令与本机 Magpie `/v1/models`（单独放在 `magpieModels`，不混入原生 `models`）。实时 `POST /dsh-agents/api/harness/configure` 在空闲会话上切换 `model`、`reasoningEffort` 或 ACP `sessionMode`。Codex 持久会话通过读取 `<CODEX_HOME>/<cliProfile>.config.toml` 合并为 `thread/start.config` 点分键覆盖来应用 `cliProfile`（文件缺失或名称不安全时明确报错，绝不发送官方协议不存在的 `profile` 参数）。只要有配置补丁在排队或执行，`turn` 与同步 `send` 都会按忙碌拒绝新消息，因此镜像排队的提示词留在镜像队列里，等配置完成并触发会话变更通知后再投递一次。镜像运行下拉列出后端声明的真实可选值；当前值未钉住时渲染禁用的 `<option value="" disabled>` 占位项而不是可点的空值项（也不会错误回显目录第一项）。Codex Profile 文件中键段含点号时会被明确拒绝（因为 Codex 覆盖路径按 `.` 切分且不解析引号），`cliProfile` 下拉也只列出能通过保存门禁的名称。

### 实时路由与错误码

- `GET /dsh-agents/api/harness/live` 接受可选过滤条件 `id`、`callId`、`parentSessionId`、`runId` 与 `profileId`；空查询返回全部会话，应答为 `{ sessions: HarnessLiveSessionView[] }`。
- `POST /dsh-agents/api/harness/run` 收 `{ harnessId, firstMessage, parentSessionId? }`，唤醒一个已启用且声明流式协议的 Harness 配置并回 `{ id, session? }`；会话挂在 `parentSessionId` 下以便实时记录出现在该 DSH 会话的活动面板，不写入小队账本运行记录。配置缺失、停用或没有流式协议时分别以 `harness-not-found`、`harness-disabled` 或 `harness-adapter-unavailable` 拒绝。
- `POST /dsh-agents/api/harness/message` 收 `{ id, text }` 并回 `{ session }`，启动一次追加轮次并立即返回运行中的快照。空文本或超过 32000 字符的文本是 `invalid-request`；正在运行或等待权限的会话返回 409 `harness-session-busy`。
- `POST /dsh-agents/api/harness/cancel` 收 `{ id }` 并回 `{ session }`；`POST /dsh-agents/api/harness/permission` 收 `{ id, requestId, optionId }` 并回 `{ session }`，请求或选项对不上时返回 409 `harness-permission-unknown`；`POST /dsh-agents/api/harness/close` 收 `{ id }` 并回 `{ ok: true }`。
- 新增错误码：`harness-session-not-found`（404）、`harness-session-busy`（409）、`harness-session-closed`（409）、`harness-session-limit`（503）与 `harness-permission-unknown`（409）。所有路由沿用 loopback 与同源围栏；写操作路由仅接受 POST JSON，请求体上限 64 KiB。

### 原生 DSH UI 集成

- 自定义 `tool.call.toolview` 槽位按每个启用配置的派生 wire 工具名 `subagent_<snake id>` 注册，在 DSH 对话工具卡片内渲染实时流式进度、权限按钮、追加消息框、取消与关闭，并轮询 `/harness/live?callId=...`。
- dsh-agents 的会话面板活动现在也列出当前 DSH 会话的 Harness 会话，作为可展开的 `harness:<id>` 条目并带状态与停止操作，同时按 `dsh-agents` 活动 id 注册 `conversation.session.panel.activity.item.content` 在那里渲染实时记录。
- agents 面板的运行记录按 `runId` 匹配 Harness 成员运行并显示实时记录，Harness 表单带有权限审批下拉；已补齐 zh/en/ru 文案。
- DSH 宿主自有的外部子代理区域没有改动：它的外部提供方缝仍然只承载最终结果，因此把外部叶子显示为静态行。流式进度出现在工具卡片、本包的会话面板活动与 agents 面板。

### 小队成员绑定

- `MemberDefinition` 与 `MemberDraft` 接受可选的 `harness` 配置 id。它与 `preset`、`permission` 互斥（混带时以 `invalid-request` 拒绝），但允许携带 `model` 与 `reasoningEffort` 作为该成员对 Harness 配置默认值的覆盖（`withHarnessOverrides`），对持久会话与提供方运行同时生效且不修改保存的配置。
- `TeamDefinition` 与 `TeamDraft` 接受可选的 `leadHarness` 配置 id，与 `leadPreset` 互斥；同带两者的草稿以 `invalid-request` 拒绝。`POST /dsh-agents/api/run` 接受可选的 `parentSessionId`，让 Harness 成员会话挂在该 DSH 会话下并出现在其活动面板中。
- `squads_run_member` 与成员卡的运行按钮直接启动 Harness 成员：CLI 运行而不创建 DSH 会话，提示词是成员简报与 `firstMessage` 以空行分隔拼接（两者有其一即可，都没有则返回 `invalid-request`），工作目录在小队钉住工作区时为该工作区路径，否则为宿主进程当前目录。
- 运行记录携带 `harness` 而没有 `sessionId`；写入时状态为 `running`，在首轮结算时（或一次性兜底路径在 CLI 退出时）结算为 `settled` 或 `failed` 并带上有界失败文本。持久会话会保持打开以接受后续轮次，后续轮次不记录为新的账本运行。缺失的配置、停用的配置或空提示词在任何记录写入之前被拒绝；缺失的适配器或其它启动失败会把已写入的记录标为 failed，并抛出 `harness-start-failed` 或拒绝它的 Harness 域错误码。
- Lead 的 `team:squad` 名册用 Harness 名称、适配器标签与可调用工具列出 Harness 成员，并要求 Lead 调用该工具时把 `description` 设为成员名，让 `prompt` 以成员简报原文开场、随后接具体任务。实时队伍视图对外部子代理渲染时不提供会话动作。

### 运行器

- 持久本机会话不经过 shell 直接 spawn CLI，把配置 `env` 合并到宿主环境之上，并把相对 `cwd` 按会话 cwd 解析。在 Windows 上，npm 生成的 `.cmd` 启动器会被解析为 JavaScript 入口并用当前 Node 可执行文件启动，因此本机探测和执行仍直接管理进程，不调用命令 shell。配置的 `timeoutMs` 约束每一轮，到期即中止该轮。
- 持久 `ssh` 会话要求 `dsh-ssh` 面提供 `openChannel`。它解析远端 `$HOME`，在 `umask 077` 下创建 `$HOME/.dsh/dsh-agents/harness-sessions/<uuid>/`（0700 目录），上传 `session.sh`（本地 0600 临时文件，包含 cwd、PATH 引导、导出的 env（包括任何密钥）、写 pid 文件与 `exec <argv>`），在远端 chmod 0600，并在远端支持 `setsid --wait` 时用它启动（使 pid 成为进程组组长），否则用 `sh` 启动。关闭会话时杀掉进程组（先 SIGTERM 再经兜底 exec 发 SIGKILL）并删除会话目录；启动失败也会删除。远端 `cwd` 是配置 `cwd` 相对远端 `$HOME` 的路径，给出绝对路径时按绝对路径运行。`session.sh` 在 `cd` 之后、导出 `env` 之前先导出基础 `PATH`（含 `$HOME/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin` 以及常见 pnpm/volta/fnm/bun/cargo/asdf/nvm 目录），使非交互 SSH `sh` 能找到 CLI 与 `node`，显式配置的 `env.PATH` 仍在其后覆盖。创建远端目录前会校验环境变量名必须匹配 `[A-Za-z_][A-Za-z0-9_]*`、启动命令名不得以 `-` 开头（与旧一次性 SSH 运行器同一道闸），不合规的配置在上传前直接拒绝。
- 旧一次性运行器只保留给未声明 `protocol` 的自定义适配器，或 `dsh-ssh` 面没有 `openChannel` 的 `ssh` 部署。本机一次性运行器不经过 shell 直接 spawn CLI，把配置 `env` 合并到宿主环境之上，适配器要求时经 stdin 送入提示词，并把相对 `cwd` 按会话 cwd 解析。可选超时先发 SIGTERM，5 秒后发 SIGKILL。
- 旧 `ssh` 一次性运行器先解析远端 `$HOME`，在 `umask 077` 下创建 `$HOME/.dsh/dsh-agents/harness-runs/<runId>/`（0700 目录），经 `dsh-ssh` 的 upload 面把本地 0600 临时文件 `prompt.txt`、`cmd.sh`、`wrapper.sh` 上传进去，可用 `setsid` 时以 `setsid` 脱离启动，否则用 `nohup`，每秒轮询一次状态，原子写入退出码，在传输每次调用 2 MiB 上限内用有界 base64 分片读取 stdout 最后 16 MiB 与 stderr 最后 256 KiB，结算后删除运行目录（杀进程无法确认或取消截止时间触发时除外），并先以 SIGTERM、5 秒后以 SIGKILL 取消整个进程组。缺少退出记录时该次运行判为失败。远端 `cwd` 是配置 `cwd` 相对远端 `$HOME` 的路径，留空则在远端 home 运行。
- 一次性运行器保留 stdout 最后 16 MiB 与 stderr 最后 256 KiB，失败诊断限制在 4 KiB。Harness 提示词限制在 32000 字符以内。

### 限制与生命周期

- 每个持久会话一个 CLI 进程。记录最多保留 300 条，每条最多 32000 字符，单轮输出在该条上限处截断。
- 空闲或等待权限的会话 30 分钟后关闭（空闲 TTL）；已关闭与失败的快照保留 10 分钟可查。插件正常卸载会取消或关闭所有会话；宿主异常崩溃后，脱离的本地或远端进程及远端会话目录可能仍在。
- 最多保留 16 个存活会话。会话表满时先逐出最久未动的空闲会话；一个空闲会话都没有时，新启动以 `harness-session-limit`（503）拒绝。
- 后续轮次不记录为新的账本运行，进程退出后也没有协议级会话恢复。

### Harness 面板

- 侧边栏「智能体」页面有 小队 / Harness 页签切换。Harness 页签列出配置的适配器标签、配置 id、派生工具名、命令、模型、可选的思考档位、Profile 配置层摘要（`cliProfile`、`appDataDir`、`agent`、`settingsPath`）、传输方式、权限审批与启用徽标，并提供 编辑、复制（以新 id 预填创建表单）、二次确认的 删除、探活、自动检测并配置 与 添加 Harness 动作。表单按基本信息、Profile 与模型、运行环境分组：Profile 快速模板（`native` 本机默认、Claude 通过内联 `settings.env` 指向本地 Magpie 网关的隔离路由、Antigravity 检测到 `agy-magpie` 时的包装器模板且不残留冲突 `--settings`）；由 `POST /harness/options` 提供的模型与思考档位下拉（原生与 Magpie 模型分组、按模型过滤档位、支持自定义值与手动刷新）；按适配器提供的 Codex `cliProfile`、Antigravity `appDataDir`、Claude/Antigravity `settingsPath` 与内联 `settings` JSON（空 `{}` 先归一化为未设置再持久化；校验为 UTF-8 字节不超过 32 KiB 的纯 JSON 对象并递归拒绝 `__proto__`/超深嵌套，优先于 `settingsPath`；Antigravity 命令为 `agy-magpie` 包装器时禁用并拒绝自定义 Settings，因为包装器自带 `--settings` 且要求 `acp` 为首个参数）和 `agent` 选择器，以及 ACP `sessionMode` 与 `authMethod`（默认自动）。自动检测并配置通过只读的 `harness/discover` 路由查找每个已注册适配器的本机 CLI：先查 PATH，再查用户级工具目录（包括 Windows 的 `~/.gemini/bin`、`~/.local/bin`、npm 与 pnpm 全局目录）。检测到且尚无本机配置的 CLI 会保存为启用的本机配置，记录解析出的真实命令路径，默认使用本机与自动批准，已有本机配置不会被覆盖。检测结果以状态分格显示可用版本或本地化的缺失提示，已启用配置以带状态徽标、对齐元信息和操作栏的卡片展示。面板不设固定阅读宽度，状态分格会随可用宽度铺开，配置卡片保持一行一张并横向占满可用宽度。小队列表与成员卡采用相同的整行卡片语言：单列全宽、图标字母、成员数量或运行状态徽标、成员预览、对齐的元信息和右对齐的操作栏。桌面图形客户端不是命令行适配器，只有可执行的 CLI 才会被识别。
- 成员表单有「运行 Harness（可选）」下拉，默认「DSH 会话」；选中后隐藏 DSH 预设与权限字段，并显示绑定到该配置选项目录的 Harness 模型与思考档位覆盖选择器。小队表单与整队运行面板提供「Lead 运行方式」选择（DSH 预设或 Harness 配置），选择 Harness 时从已配置档案中选择（可标出停用或未列入当前列表的配置）。运行记录用 Harness 徽标标出 Harness 运行（含 Harness Lead 的整队运行），在 `sessionId` 缺失时隐藏打开会话动作，并在 Harness 会话存活期间按 `runId` 匹配显示实时记录。

## 输入框 @ 唤醒

- 客户端半区通过 `inputTriggers` 注册一个 `@` 触发源：输入 `@` 时候选菜单多出「智能体」分组，列出所有小队的全部成员（标注所属小队与运行方式：DSH 预设或 Harness 配置）以及已启用的 Harness 配置；候选按名称、Handle、小队与运行方式过滤排序。
- 首位（leading）选中或手工输入 `@名称` 并按空格，会把该 token 变成 `@名称` 命令芯片；随后输入任务并回车即由插件直接唤醒：DSH 成员新建其成员会话并自动打开；Harness 成员启动 Harness 会话并记录运行；直接选 Harness 配置则调用 `harness/run`。任何 Harness 唤醒都会立刻在右下/右上方的全框悬浮实时面板（`shell.overlay`）里显示实时记录、状态、继续追问输入框、取消与关闭按钮，面板可随时收起；同一会话仍挂在当前 DSH 会话下，实时记录也会出现在它的活动面板。
- 不输入任务直接回车时，成员按已有简报启动（等同点播）；直接唤醒 Harness 配置则要求任务文本。附带附件的唤醒在本地拒绝而不调用运行路由；行内（inline）`@` 选取只插入纯文本提及，不会接管整段草稿。持久化草稿中的 `@名称` 芯片通过同一触发源的 `matchClaim` 在原位恢复。一次性兜底运行没有实时会话、或会话已结束/过期时，悬浮面板直接说明状态而不是无限加载。

## 安装


```sh
pnpm add @linxin666/dsh-agents
```

经 profile patch 挂载插件行；bundle 自带一行 host 半区，行名与包名完全一致。

## 配置

- `enabled`（默认 `true`）：挂载两本账本、Harness 运行时及其 `agentsHarness` 服务、路由、模型可调用工具、成员简报段、`team:squad` 名册上下文，以及整队 Lead 需要的 Team 模式开关；关闭时该行不注册任何东西、不持有锁，也不注册任何工具。
- `announceToAgent`（默认 `false`）：向 agent 系统提示加入 `plugin:agents` 的工具面公告。volatile，改动作用于下一条提示词；保持关闭时提示词一字不改，agent 只能从自己的工具清单认识这些工具。
- `autoOpenTeamLive`（默认 `true`）：当前屏幕会话有子代理开始运行时，若右侧栏未显示「小队现场」则自动打开或聚焦该页签。volatile，拨动即时生效；配置尚未加载完成时不按默认值抢弹，已关闭时即使刷新或重启也不会自动打开。
- 账本目录为 `$DSH_HOME/dsh-agents`，同时存放小队账本与 Harness 账本，与本家族每个插件解析自身存储的方式一致。
- `announceToAgent` 与 `autoOpenTeamLive` 开关都在本插件于设置页「Web 扩展 → Web 插件」的设置卡上，写的是运行时配置：拨动它即时生效，无需重启。`enabled` 不在那张卡上，而在 bundle 的 profile 行上，因此关掉插件要改那一行并重新加载；卡上有一段只读说明指出这一点，并说明总开关会停掉什么。

## HTTP 接口

```text
GET  /dsh-agents/api/state
POST /dsh-agents/api/team
POST /dsh-agents/api/team/delete
POST /dsh-agents/api/member
POST /dsh-agents/api/member/delete
POST /dsh-agents/api/run
POST /dsh-agents/api/squad/run
POST /dsh-agents/api/squad/design
GET  /dsh-agents/api/squad/formations
POST /dsh-agents/api/squad/formations/start
POST /dsh-agents/api/squad/formations/read
POST /dsh-agents/api/squad/formations/step
POST /dsh-agents/api/squad/formations/debrief
POST /dsh-agents/api/describe
POST /dsh-agents/api/harness
POST /dsh-agents/api/harness/delete
POST /dsh-agents/api/harness/probe
POST /dsh-agents/api/harness/run
GET  /dsh-agents/api/harness/live
POST /dsh-agents/api/harness/message
POST /dsh-agents/api/harness/cancel
POST /dsh-agents/api/harness/permission
POST /dsh-agents/api/harness/close
```

- 浏览器半区去掉前导斜杠，与任务看板的前缀处理一致；页面挂载期间轮询 `state` 刷新。
- `state` 还会带上本部署提供的工作区与 agent 预设（各自没有可提供项时省略该字段），小队表单的工作区、Lead 预设两格因此是下拉选择而不是手打 id。它还会带上 `harnesses`、`harnessAdapters` 与可选的 `sshHosts`：没有挂载 Harness host 服务时省略 Harness 字段，Harness 账本损坏时只省略 `harnesses`，而不是让这次读取失败。
- `harness` 收 `{ harness: HarnessProfileDraft }` 回 `{ harness: HarnessProfile }`；`harness/delete` 收 `{ harnessId, confirm: true }` 回 `{ ok: true }`；`harness/probe` 收 `{ harnessId }`，做一次版本探测后回 `{ version }`；`harness/run` 收 `{ harnessId, firstMessage, parentSessionId? }` 并回 `{ id, session? }`。全部路由沿用 loopback 与同源围栏；写操作路由仅接受 POST JSON，请求体上限 64 KiB。
- `describe` 用本部署自己的模型路由（优先目录默认，否则目录第一条）起草一段小队简介，只回正文：没有模型服务或没有可用路由时以稳定 code 拒绝，表单退回可编辑模板，而不是存下一段空简介。
- 阵型路由与 `squad_formation_*` 工具共用同一 loopback/同源围栏与 64 KiB JSON 上限：`/squad/formations`（GET）列出预设与近期运行，`/start` 创建，`/read` 收 `{ operationId }` 读取，`/step` 门控认领与报告，`/debrief` 实跑 objectives。其 HTTP 拒绝码为 `formation-unavailable`（503）、`formation-not-found`（404）、`formation-paused`（409）、`formation-gate`（409）与 `objective-outside-workspace`（400）。简报与预算提问复用既有 Unified Ask 路由（`GET /asks`、`POST /asks/answer`）：`GET /asks` 返回未回答的 Ask，`POST /asks/answer` 校验 `{ askId, version, answers }`（`ask-stale`、`ask-version-mismatch`、`ask-already-answered`、`ask-not-pending` 回 409，`ask-invalid-answer` 回 400）。
- 失败一律是 JSON：稳定 code 加一句有界文字；协议上不出现堆栈、账本内容或会话文本。

## 存储

- 单个 JSON 账本 `$DSH_HOME/dsh-agents/ledger.json`，以 fsync 临时文件加 rename 写入，经 `ledger.json.lock` 由唯一 pid 占有；其 `runs` 数组只保存会话运行记录，使支持 Harness 之前的版本仍能正常读取。
- Harness 运行历史保存在 `$DSH_HOME/dsh-agents/harness-run-history.json`（schema 版本 1，最多 200 条，在账本锁保护下以同样的原子 rename 写入），只存没有会话 id 的 Harness 运行记录；打开时滞留的 `running` 记录归为 `failed`、旧版混入账本的 Harness 记录会被迁出，损坏的历史文件会被忽略而不会停用全部小队功能。
- 不可读、损坏或代次不符的账本会被明确报出并原样保留：本插件从不重置、隔离或覆盖用户的定义。
- Harness 账本 `$DSH_HOME/dsh-agents/harnesses.json`（schema 版本 1）以同样方式写入并在 `harnesses.json.lock` 下持有；缺失的 Harness 账本在首次打开时创建为空账本，不可读或损坏的则以 `ledger-corrupt` 报出并原样保留。
- 插件正常卸载会取消所有被跟踪的 Harness 运行，并取消或关闭所有存活的 Harness 会话；宿主异常崩溃后，脱离的本地或远端 CLI 进程可能仍在运行，而记录里的运行会在下次打开时被校正为 `failed`。
- 阵型运行存放在 `$DSH_HOME/dsh-agents/formation-operations.json`（schema 版本 1，保留最新 100 次，采用与小队账本相同的 fsync 临时文件加 rename 原子写入）。打开时清理过期的 `briefingAskId` 与 `budgetAskId`，仍为简报等待态的运行重新打开简报 Ask；不可读或损坏的文件以 `ledger-corrupt` 拒绝并保持字节原样。
- 私有阵型技能文件存放在 `$DSH_HOME/dsh-agents/private-skills/<name>/SKILL.md`（在所有共享技能根目录之外）；文件保留在磁盘上便于审计，而存活的 `ctx.skills` 注册只绑定在活动运行的 Lead 作用域上，运行结束或卸载时即释放。

## 安全模型

- 路由围栏无条件拒绝跨站标记。随后，宿主 connection 准入通过的请求放行；未获准入时，仍要求 loopback 套接字与浏览器同源信号。
- id 与时间戳由 Host 铸造；带未知字段的草稿直接拒绝而不合并，调用方无法给自己的行盖戳。
- `@` 唤醒复用 `/run` 与 `harness/run` 两个写路由：它们与其它路由共享同一 loopback/同源围栏与 64 KiB 请求体上限；`parentSessionId` 只作为有界不透明过滤键保存，用于把实时会话显示在对应 DSH 会话的活动面板。
- 成员简报是用户自写文本：独立 DSH 成员运行时经系统提示词送达该成员自己的会话；Host 委托的 teammate 经同一提示词段与首条任务消息送达子会话；Harness 成员作为交给 CLI 的任务文本开头；整队运行时还经 `team:squad` 名册上下文送达 Lead 会话，供原生兜底使用。其它会话看不到它。
- Harness CLI 按配置的权限审批模式运行。`auto`（默认）自动应答 CLI 的权限请求，保留此前无人值守的全权限行为：ACP 优先选一次性的 `allow_once`，其次 `allow_always`，遇到选择题（同一 allow 类型有多个选项）时停在会话上等人工选择而不是猜测；Claude 以 `--dangerously-skip-permissions` 启动；Codex 以 `approvalPolicy: 'never'` 与 `sandbox: 'danger-full-access'` 启动。`manual` 把权限请求停在会话上（`status: waiting-permission`）并送到本机 loopback/同源 UI：ACP 按 agent 发来的选项原样提供，Claude 的 `can_use_tool` 提供 allow/deny，Codex 的命令与文件修改审批提供 `accept`、`acceptForSession`、`decline` 与 `cancel`；Claude 手动模式以 `--permission-prompt-tool=stdio --permission-mode default` 启动，Codex 手动模式使用 `approvalPolicy: 'on-request'` 与 `sandbox: 'workspace-write'`。无法询问权限的一次性回退会在进程启动前拒绝 `manual` 配置（Claude Code、Codex 与 Antigravity）。
- Harness 配置的 `command`、`args`、`env` 与 `cwd` 是用户自写的配置，以宿主用户权限（`ssh` 传输时为 SSH 账户权限）执行。本插件没有自己的凭据存储——各 CLI 使用自己的登录——但 `env` 条目（包括用户放入的 API key）以明文存放在仅所有者可读的 Harness 账本（0600）中，并返回给受信任的 agents 面板；持久 SSH 会话也会把它们写进远端 0700 会话目录的 `session.sh`，该目录在关闭或启动失败后删除。旧 `ssh` 运行器以 umask 077 创建远端运行目录（0700 目录；启动器写入的文件在同一 umask 下为 0600），并在确认结算后删除。
- 提示词经 stdio（一次性兜底路径经 stdin 或 argv）传给 CLI，并被发送到该供应商的模型；Harness 工具不向模型提供模型或预设选择。
- `agentsHarnessNative` 是宿主进程内的能力面，不注册任何 HTTP 路由；其 `catalog()` 返回完整的 `HarnessProfile`（含 `env` 与 `settings`），消费方插件在向网络或浏览器转发前必须自行投影为非机密字段。它的 `options`/`launch` 在宿主侧构建并校验 profile，要求目标适配器声明持久流式协议且 `dsh-ssh` 提供 `openChannel`，远端 `cwd` 必须是绝对 POSIX 路径。
- Objective 命令是传给 `squad_formation_plan`（或 `/squad/formations/start`）的 shell 命令，在 debrief 时以宿主用户权限在宿主上执行。只有工作目录被限制在工作区根目录内（相对 `dir` 加执行前的 `realpath` 符号链接检查），命令字符串本身并不是沙箱。确认简报或对不可信计划跑 debrief 前请先审阅 objectives。
- 私有技能的作用域注册隔离的是各 Lead `Agent` 的技能目录可见性，因此不会遮蔽其它 agent 的同名技能；作用域分层不是文件系统、进程或网络沙箱。预算暂停门控的是本包的 `squad_formation_step` 认领；若 Lead 无视门禁直接调用 `agents_delegate`，阵型状态本身不拦截该原生工具调用。

## 已知限制

- 工作区钉住是可选的：未钉住的小队直接在宿主默认会话目录里运行；已钉住的工作区不会被忽略——本部署没有可用来校验它的工作区注册表时以 `workspace-unavailable` 拒绝，注册表里没有这条 id 时以 `workspace-unknown` 拒绝。
- 钉住的预设必须由宿主注册表提供；未知或损坏的预设会在任何会话存在之前 fail closed。
- 注册了 `complete` 系统提示词段的预设独占提示词，独立成员运行的 `dsh-agents:member-brief` 段会被丢弃；委托 teammate 仍能从首条任务消息开头收到简报，但收不到持久的系统提示词段。该例外与兜底设计见 [docs/member-prompt.md](docs/member-prompt.md)。
- 思考档位只随它所属的模型钉住一起下发，因此只钉档位未钉模型的成员按会话默认运行。
- 运行历史保留最新 200 条；更早的记录随其引用到的定义一并丢弃。
- 工具发起的运行与页面发起的运行消耗同样的 API 配额，且整队运行可以在一扇浏览器窗口都未打开时启动。
- 整队运行工具只带目标、不带首条消息，因此必须从用户指令开场的 Lead 要从页面启动；`squads_run_member` 接受 `firstMessage`。
- 创建并运行定义的 agent 是在自行消耗配额：工具由模型驱动，每次运行都是一个真实会话。
- `squads_create` 带 `members` 时不是一次原子写入：参数先全部校验，随后建队并逐个加成员，因此只加进部分成员的中间态只可能在账本写入本身失败（例如磁盘错误）时出现。再调一次 `squad_member_add` 即可补齐。
- 成员声明的权限只约束成员运行。teammate 在被启动的那一刻继承父会话的权限，因此成员需要的权限高于 Lead 时，定义本身给不了。
- `agents_delegate` 用部署自己的 `spawn` 子代理提供方启动 DSH 成员；部署省略或改名该提供方时，在任何子会话启动之前以 `session-create-failed` 失败。
- 经 `agents_delegate` 启动的 Harness 目标仍是外部一次性运行：不能给它发消息、分配 Team 任务，也不会出现在 `list_agents`；它的完成结果作为子代理通知送达。
- 通用 Team 名册为每段简报只带 160 字符的有界摘要；完整简报只在 `agents_delegate` 启动该成员时读取。
- 通用 Team 名册只出现在启用了 Team 模式的存活根会话；teammate 与未开 Team 模式的会话没有通用名册。
- 实时队伍视图要求部署为 Lead 会话发布 `subagentCatalog`；完全不发布的部署会把名册读作不可用，运行记录照旧可用。
- Harness 实时进度显示在工具卡片、dsh-agents 会话面板活动与 agents 面板，不显示在 DSH 自有的内置外部子代理列表里：宿主那一区域的外部提供方缝仍然只承载最终结果，并把外部叶子显示为静态行。
- Claude Code 与 Codex 走 ACP 需要第三方适配器，因此官方二进制改用各自的原生流式协议（供应商提供原生协议时用原生协议，说 ACP 的 agent 用 ACP）；Kimi Code 与 Antigravity 说 ACP。
- Codex 除命令与文件修改审批之外的服务端请求以 `-32601` 拒绝，ACP 除消息/思考块与工具调用之外的 update 变体被忽略。后续轮次不记录为新的账本运行，进程退出后也没有协议级会话恢复。
- 旧一次性兜底运行是一次性的：只接受文本提示词，不接收后续或引导消息，也不流式推送进度；结果在 CLI 退出时到达。它保留 stdout 最后 16 MiB、stderr 最后 256 KiB 与 4 KiB 失败诊断，而持久会话保留有界记录。
- 每个 Harness 配置都需要先安装其适配器子插件，并安装且登录对应的 CLI 二进制；本包不内置 CLI，也没有自己的凭据存储。
- `ssh` 传输要求挂载 `dsh-ssh` 并在那里配置好主机别名；持久 SSH 会话要求 `dsh-ssh` 构建带 `openChannel`，没有它时 ssh 配置回落到一次性运行器。远端 `cwd` 相对远端 `$HOME`，持久会话给出绝对路径时按绝对路径运行。
- Harness 成员不能钉住 DSH 预设、权限、模型或思考档位；它只带名称、Harness 与简报。
- 小队没有钉住工作区时，Harness 成员运行的工作目录回落到宿主进程的当前目录。
- Harness 账本与小队账本相互独立：Harness 账本损坏时页面省略 Harness 状态，而不是让小队页面失败。
- 启用的 Harness 配置若未挂载对应适配器子插件，既不注册子代理提供方也不注册模型工具。
- Harness Lead 在 DSH 之外运行：它拿不到原生 Team 模式、任务板或 DSH 子代理工具，也不能调用名册中的成员；名册与目标只作为首轮提示词上下文，它用自己的 CLI 工具完成目标。
- 直接唤醒 Harness 配置要求该适配器声明了持久流式协议；一次性兜底适配器以 `harness-adapter-unavailable` 拒绝。直接唤醒不写入小队账本运行记录，只产生实时会话，可在全框悬浮实时面板与当前 DSH 会话的活动面板查看。
- 悬浮实时面板是客户端内存状态：页面刷新后不自动重新弹出，但会话在存活期内仍可在当前 DSH 会话的活动面板找到；以 `runId` 唤醒的 Harness 成员若走一次性兜底没有实时会话，面板会提示到智能体面板运行记录查看。
- `@` 唤醒不接受附件；行内（非首位）`@` 选取只插入纯文字提及。手工输入 `@名称` 并加空格认领依赖本地已缓存的状态，持久化草稿中的芯片恢复依赖同一名称仍可解析。
- Harness 成员与 Harness Lead 都只绑定已配置的 Harness 档案；command、env、权限与传输在「Harness」页签配置，成员的 Harness 绑定与 DSH 预设字段互斥，Lead 的 `leadHarness` 与 `leadPreset` 互斥。
- 阵型运行由 Lead 会话驱动 `squad_formation_*` 与 `agents_delegate`，宿主不另起并行进程池或 PTY 会话。经 `agents_delegate` 启动的外部 Harness teammate 是一次性运行，收不到 `send_message` 返工消息；需要评审返工闭环的工作请用 DSH 成员目标。
- `budgetCny` 读取的是 `dsh-usage` 折算的 CNY 成本，而 `dsh-usage` 只为 DeepSeek 官方路由计价；订阅、中转与非 DeepSeek 路由只记录 tokens、折算成本为 0。非 DeepSeek 路由占大头时请搭配或改用 `budgetTokens`。
- Unified Ask 账本与答案等待器保存在内存中。宿主重启打开时会先剥离旧 ask id：仍处简报期的运行重新打开简报 Ask，仍超预算上限的运行在打开时立即重开预算 Ask；重启前的旧 ask id 作答会回 `ask-not-pending` 或 `ask-stale`。
- `dsh-usage` 消费样本环最多保留 8,192 条、7 天（`spend-events.json`）：运行时长超过该窗口时只统计保留窗口内的样本。

## 测试

```sh
pnpm --filter ./packages/dsh-agents test
pnpm --filter ./packages/dsh-agents typecheck
```

## 模型选择器直接运行小队与 Harness

模型选择框根菜单（Hero 首页和会话内底部输入框共用）提供「小队与 Harness」入口，进入后可搜索并选择整队、任意小队成员或已启用的 Harness。未选过目录模型的会话会被宿主模型菜单直接带进模型列表页，因此镜像会话改为在模型按钮上直接显示当前 Harness 运行标签，点击该标签即打开 Harness 切换面板。

- 从模型菜单选 DSH 小队或成员时，只把目标写入当前会话的 AgentTargetStore 并留在当前输入框（模型按钮通过 conversation.input.model.label 显示目标名；改选普通模型自动清除绑定）。首次发送提示词时，才在当前同一个 sessionId 上应用预设、权限、模型与思考档位以及成员简报或小队 Team 账本，然后交给原生 remote.session.prompt 执行，标题按首条消息自动生成。
- Harness 与绑定 Harness 的成员或 Lead 点选时同样只在本地绑定并留在首页输入框；首次发送时才把原生镜像直接建立在当前这个存活 Session 上（localId = sessionId，不跳页），运行 CLI 回合并以 agent/assistant-stream 帧与原生追加事件渲染。镜像 id 的发送、取消与外壳丢弃仍经 /native-mirror/* 路由（丢弃为 POST /native-mirror/close，按 localSessionId 丢弃镜像 shell：关闭 CLI、归档冷日志并移出登记表，重复调用幂等），用户气泡只显示输入原文，简报前缀只发 Harness；思考与 Markdown 流式进入原生助手气泡，工具卡片与停止按钮均为原生，取消、权限审批卡、CLI 重开与跨标签页镜像 id 刷新机制不变。发送拦截注册在与其它客户端插件（如 dsh-ssh 远程镜像）共用的 method-interceptors 协作链上，链状态挂在服务对象实例而非模块内，HMR 与多实例不会互相覆盖；Harness 目标接管失败（宿主返回非镜像结果或启动抛错）时，发送会以输入框错误明确失败并保留目标绑定供重试，绝不静默退回本地模型循环。
- 镜像会话的模型按钮显示 profileName · modelLabel · effort，实时配置或切换成功后经 invalidateMirrorStatus 同步刷新。点击该标签会弹出承载 AgentModelMenuPane 的面板：上半部可实时切换当前 Harness 会话的模型、思考档位与会话模式（仅空闲时下发，后端错误原因直接透传），下半部列出 Harness/小队/成员目标，在同一 sessionId 上原地切换 Profile。非镜像的待发送目标仍在按钮上显示目标名并打开根菜单。
- 镜像会话输入仅支持文本；携带图片或文件附件会拒绝并在输入框提示；取消正在运行的镜像回合会同时清除仍在队列中未发送的乐观回显气泡。Harness 错误条目会让回合以原生错误 `turn/end` 原因结束，由官方聊天的 `turn-error` 视图直接显示错误，而不会渲染成模型助手正文。带 `firstMessage` 的启动若在投递首条消息时失败，新建的镜像会从侧边栏与镜像登记表中回滚清除。当本地镜像会话被永久删除（`workspace/session-deleted` 或 `api-session/removed`）时，对应镜像记录与登记表行只清理一次——关闭 CLI 会话与镜像数据并解除挂载，但不归档冷日志；普通的冷释放（`api-session/added` 且 `agentAvailable: false`）保留镜像记录以便重连。后台超长排队消息被单次丢弃时也会写入原生错误回合并退休滞留的乐观气泡；Harness 会话连续重开失败达到三次后暂停后台队列投递，直到下一次显式发送再恢复，而不是每次轮询都反复拉起进程；轮询到的镜像运行状态也会校正客户端 `running` 与停止按钮。若宿主重启后底层 CLI 会话已不在存活，打开切换面板或应用实时配置时会先自动重开一个去重后的底层会话，再读取选项或下发配置。
- `@` 唤醒 Harness 或 Harness 成员同样直接打开上述原生会话，不再挂载 `shell.overlay` 唤醒浮层。
