# dsh-task-board · DeepSeek Harness (DSH) 自动化任务看板与 Cron 定时调度插件

[English](README.md) | 中文

<p align="center">
  <img src="https://img.shields.io/npm/v/@linxin666/dsh-client-ui-task-board?style=flat-square" alt="Version">
  &nbsp;
  <img src="https://img.shields.io/badge/DSH-%3E%3D0.4.0--alpha.2-4c6ef5?style=flat-square&amp;labelColor=454a54" alt="DSH">
  &nbsp;
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="License">
</p>

<p align="center">
  <strong>DeepSeek Harness（DSH）官方 Web GUI 与桌面客户端自动化任务管理与长程后台执行引擎</strong><br>
  <em>Host 权威事务账本 · 父卡自治派发子任务 · 离线 Cron 与防休眠电源保护 · GitHub Issue-to-PR 闭环</em>
</p>

一个高可用、可热插拔的 DeepSeek Harness (DSH) Web GUI 与官方桌面客户端任务自动化插件，提供 Host 权威任务账本、真实 DSH 会话自动化执行、Cron 表达式后台定时调度、跨平台空闲睡眠保护与父卡自治派发子任务。用户无需常驻浏览器，即可在后台无人值守运行代码巡检、健康检查与定时自动化流水线。插件只通过 `cordis.patch.yml` 与 profile 机制挂载，零修改侵入 DSH 官方源码。

- 宿主权威架构与离线后台执行：浏览器仅为异步视图，关闭页面或断网不影响 Host 调度、会话执行与原子账本结算；内置跨平台防休眠电源管理（macOS/Windows/Linux），允许显示器息屏同时阻止整机闲置休眠，确保无人值守长程自动化。
- 树状子任务的父卡自治派发：任务可以带子任务，深度按部署设置 1 到 3 层。执行一张卡只开它自己的一个会话：Host 不为子任务开任何会话，这个会话自己用 `task_board_get` 读子卡、用 `subagent` 按依赖顺序派发、完工前用 `task_board_manage` 回填结论。还有未完成子任务时，这次执行改用看板配置的派发预设（默认梁神 `liangshen`）。
- 全自动 GitHub 闭环、冻结交接与智能工具面：无缝双向同步 GitHub Issues，自动驱动 Agent 修复并创建关联 PR；支持 `<<<FREEZE` 会话上下文安全快照与交接包；提供 8 项面向模型的原生工具，支持 Agent 自主规划与外部执行结果登记。

## 功能

卡片保留多行标题、描述预览及可见的元数据。预览去除 Markdown 标记，详情中的描述与 Prompt 按安全 Markdown 渲染，不执行原始 HTML 或自动加载远程图片；超过约八行的内容默认按固定高度钳制并带渐隐提示，点「展开全文」展开、可再收起（展开后的全文在随视口高度封顶的区域内滚动，不会把详情面板撑高），未超出的内容原样渲染且无切换按钮。任务原文保持不变。标题开头的方括号前缀（如 `[Bug]:`）渲染为类型徽章，描述预览跳过 Issue 表单的模板内容（勾选列表、小节标题、空字段占位），存在摘要类小节时优先取它。卡片左侧色条显示最近一次执行（运行中、成功、失败、取消）；所在列与该次执行不一致的卡片标注为手动结算。每列显示能区分卡片的时间——待规划/待办为创建时间、运行中为开始时间、已完成/已失败为结算时间——按 Host 时区读取。最近一次执行的会话可直接从卡片打开。每个列头都可切换紧凑单行卡片（已完成列默认紧凑，选择保存在浏览器中）。五个主列与归档先按提供方来源分组——GitHub 显示完整 `owner/repository`——未被提供方认领的卡片进入「本地任务」组；来源组按名称排序，折叠选择按浏览器保存。已完成的来源组默认折叠，其他主列与归档默认展开，搜索总会露出命中的分组。已完成、已失败与归档在每个来源组内部再按「今天 / 近 7 天 / 更早」分组，该来源超过 30 张卡时折叠最早一组，搜索时不折叠。

- **任务看板 UI**：看板是 shell 自己的中栏面板——它像桌面版【插件】页那样，向 shell 的官方侧栏面板列表贡献一行、向布局的中栏座位贡献一页，因此行的几何、选中高亮、折叠 rail、标签与语言切换都由 shell 统一负责；看板提供六列布局（待规划、待办、进行中、待验收、已完成、已失败）、搜索、任务详情、归档/恢复、执行历史和执行会话跳转。五列都可以手工切换：拖拽卡片或从详情页的「移动到…」菜单切换状态，只写列、不产生执行记录——「已完成」「已失败」声明工作在受追踪的执行之外结束（或失败），「进行中」则表示工作正在进行但没有对应会话；真正在执行中的卡片在结算前拒绝任何移动。归档任务除恢复、删除和查看 transcript 外保持只读，恢复前不能手动或定时执行。
- **服务端列规则与待验收列**：由会话生命周期驱动的列迁移只在 Host 服务端计算；浏览器镜像只提交显式动作并渲染已确认快照。回合以非失败结果结束时，卡片在「进行中」（`running`）保持 4 秒稳定期，只有期间会话确实保持停止且卡片未被人移走、未重新启动，才移入「待验收」（`review`）并写入 `lastReply`（截断到 1,500 字符的最终回复）。报告有待处理用户输入（审批或提问）的会话、或以 `blocked` 结束的回合会让卡片留在 `running` 并显示「需要你处理」徽章（`needsYou`）；自动会话跟随绝不写入 `done` 或 `todo`——它们只来自人或 agent 的显式移动指令（以及 GitHub issue 关闭/重开这类显式提供方同步周期）。失败执行仍进「已失败」，无未结算执行时手动移动仍覆盖全部六列。
- **Board context 标记与客户端折叠**：执行 Prompt 末尾在精确标记（换行、换行、`---`、换行、`[Board context]`）之后附上 `[Board context]` 区块，写明卡片 id、当前列、其他未完成卡片与看板工具指引。客户端 Markdown 视图按该标记切分，只渲染标记前的正文，把后续上下文放进默认关闭、标题为「看板上下文」的 `<details>` 折叠块，避免注入的上下文说明淹没卡片正文。
- **Parallel 自动补位（按电脑本地）**：看板头部提供自动补位开关与数量选择器（`parallel`，0 到 20 的整数，默认 `0` 即只手动启动）。开启且看板处于启用状态时，Host 在空出运行位时从 `todo` 顶部按列内 `order`（其次账本顺序）取够 `parallel` 张可运行卡片启动，`running` 卡片满 4 秒进入 `review` 后也会触发补位。权限确认门、每日额度上限、工作区与预设门禁照常生效；自动启动失败的卡片记录本地 `error` 并被跳过，直到人编辑或移动它。`parallel` 是存在 Host 账本里的本机设置，绝不写入或读取共享项目文件，因此拉取队友文件不会替你打开自动运行。
- **共享项目文件**：把非 volatile 配置 `sharedBoardProjectDir` 设为本机项目目录后，看板与 `<projectDir>/.dsh/boards.json` 同步卡片。文件只包含团队共享的卡片字段（`id`、`title`、`description`、`prompt`、`status`、`order`、`parentId`、`mode`、`model`、`reasoningEffort`、标签名、`movedAt`、`createdAt`、`updatedAt`），按键与 id 排序输出规范 JSON；本机运行字段（`parallel`、`workspaceId`、权限与确认时间戳、执行记录与会话绑定、附件、定时计划、扩展集成载荷、`lastReply`、`needsYou`、`error`、交接与冻结数据）只留在 Host 账本。文件变更只覆盖共享字段，不改写未结算执行卡片的列或任何本机字段；不是合法 JSON 或带 Git 合并冲突标记的文件既不读取合并也不写回，直到修复。原先在文件中而切分支后消失的文件内卡片只在看板视图隐藏、不删除本地记录，回到文件时重新显示。
- **收集游离会话（gather）**：头部「收集会话」按钮（或看板同源栅栏后的 `POST /api/task-board/gather`）按 `sessionId` 字节序升序，确定性地收集没有任何卡片通过执行 `sessionId` 或跟踪会话 id 持有的会话，跳过空白会话与子代理子会话。正在工作或等待用户输入的会话进入 `running`（有 pending input 时带 `needsYou`），已停止的会话进入 `review` 并带 `lastReply`；这些卡片写入 `trackedSessionId` 与 `tracked: true`，不伪造执行记录。重复执行 gather 不会新增重复卡片，此后 Host 会在 `running` 与 `review` 之间继续跟随被收集的会话。
- **会话工作目录解析（`workingDirectory` / `workingDirectoryHost`）**：从对话用户消息建卡推断所属工作区时，从会话列表投影快照读取目录（优先 `projectionsBySession` 全量投影 `workingDirectory`，其次列表摘要 `projectionValues.workingDirectory`，最后回退列表行 `cwd` 即会话 `header.cwd`），因此会话目录移动后仍能选中当前本地目录；宿主未提供这些投影时回退 `cwd`。当会话选择了非本地执行宿主（`workingDirectoryHost` 非空，形如 `{ id, cwd }`）时，`localDirectory` 仍是本机工作目录并用于匹配本机工作区（绝不拿远端 `host.cwd` 去撞本机工作区路径），`executionDirectory` 则解析为 `host.cwd`（与官方 `executionWorkingDirectory()` 语义一致），供区分本机与远程执行路径的调用方读取；不改变任何既有执行目录安全边界。
- **两个互补的自动化入口**：shell 官方「自动化任务」页管理 Host Schedule 服务里的提醒与定时提示；「任务看板」管理卡片、子任务、真实会话执行、cron 与执行历史。两个入口同时保留，用户可按任务形态选择，看板不会隐藏或接管官方页面。
- **任务详情的布局与折叠**：任务详情在宽视口上是双栏——左栏是任务本身（描述与执行 Prompt 共用一组标签页，有描述时默认显示描述，执行 Prompt 页可一键复制；其后是标签、子任务、冻结快照、交接包），右栏是这次执行会怎么跑（执行设置、定时运行、执行记录）；窄视口按同一顺序退回单栏。状态徽标与「移动到…」菜单都在标题栏，删除收进「更多操作」菜单并仍需确认，底栏只留创建时间、编辑与执行。执行设置里的工作区、Agent 预设、权限、模型与思考档位以「标签 / 选择框」紧凑行常驻可见，会话复用（同一对话继续）收进一行「运行方式」，收起时在行上回显是否已开启，因此不展开也知道这张卡会怎么跑。定时运行与执行记录各占一行折叠：定时行说明是否启用与下次触发时刻，执行记录行说明次数与最近一次结果，记录本身默认只列最近五次，展开才看全部。权限确认门不折叠。视图内字号只有三档（标题、正文、元信息），状态与结果徽标共用一套填充色槽位，折叠行与按钮的命中区不小于 44 像素。
- **续接卡片（数据面）**：新建任务时可粘贴会话输出的 `<<<FREEZE … >>>FREEZE` 冻结块，解析为「目标/进度/下一步」快照随任务持久化（v3 账本）；卡片带冻结徽标，详情页可读完整快照与冻结时间，搜索覆盖快照文本，归档/恢复与普通任务一致。快照在协议层复用冻结安全门：敏感模式自动替换为 `[REDACTED]` 并标记、以 `/` 开头的命令行整体拒绝、每字段 8 KiB 上限。
- **交接包与权限确认门**：续接卡片可附交接包——钉住三元组（工作区/agent 预设/权限）加文档与脚本引用。执行时交接包三元组覆盖普通钉住字段，引用以交接前言随 Prompt 下发。有效权限高于部署权限基线——未钉住 `sessionDefaultPermission` 时即宿主自己的默认权限预设——的绑定处于待确认状态：手动执行被拒绝、cron 跳过该卡并滚动到下一触发点，任务详情中的确认按钮完成人工确认；此后任何权限或交接包变更都会重新武装确认门。
- **领卡来源声明包裹与来源审计**：执行续接卡片（带冻结快照的卡片）时，任务指令被来源声明模板强制包裹——冻结时间、来源会话与未经人工审查提示，组合在交接前言之后，使接手 Agent 对卡片文本中的存储型提示注入保持警惕。create/update 动作的发起方会话织入快照（frozenBy，快照被替换时重新盖章），run/rerun 的发起方会话连同冻结来源的捕获副本一起落在执行记录（initiatedBy）上，两者均可在任务详情查看。发起方为客户端断言的审计元数据，不构成信任边界。
- **任务标签（issue #1521）**：每个任务可带最多八个标签。标签在卡片上渲染为带色调的徽章——色调由标签名哈希得到，因此同一标签永远同色，也不需要存储颜色；看板顶栏据此提供多选标签筛选，候选项来自全账本在用的标签（含已归档任务），搜索也会匹配标签名。填了「执行提示」的标签会在每次执行前以 `标签提示` 段注入到执行 Prompt 之前；没填的标签只作展示与筛选，因此无标签任务的 Prompt 与加入该功能前逐字节一致。标签在首次执行后仍可编辑：它们给任务分类、塑造下一次运行，而不是「已经跑过什么」的凭证。筛选行的**管理标签**入口会打开标签管理器：列出每个在用标签及其任务数，重命名会写到所有卡片上（与已有同名标签合并，并保留该标签的执行提示），删除会从全部任务（含已归档）上移除。两者都是 Host 的整账本事务，因此多个窗口看同一块看板时状态一致。
- **执行快照与跑后编辑**：每次执行在开启瞬间把当时的执行 Prompt 与标题冻结为该执行记录的字段（`promptSnapshot`/`titleSnapshot`），因此已结算卡片的标题、描述与 Prompt 在两次运行之间保持可编辑——修改只影响下一次运行，执行历史永远从各自记录的快照作答，而不是卡片当前文本；没有这两个字段的旧执行记录照常展示，绝不回填伪造。附件不随此解锁：执行记录不快照附件，附件仍在首次执行后固定，改动请走「修改并新建副本」。运行中的卡片与归档卡片依旧锁定内容。
- **标签清理**：标签管理器里的**清理**一行给出一个阈值输入框（默认 5，可填 1 到 99），用来清掉看板已经不再使用的标签。携带某个标签的任务数小于该阈值、且这些任务全部是已完成或已失败时，这个标签成为候选；已归档卡片按同一口径参与，所以归档后已结算的卡片会让它的标签放行，归档后仍未完成的卡片会把标签留住。清理先算出候选再动账本：没有候选时只说明这一点、不碰账本；有候选则打开确认框，逐个列出标签与携带它的任务数，确认后每个标签都走管理器的删除按钮所用的同一笔整账本删除。标签会从所有卡片（含已归档）上移除，执行提示随之一并消失，任务本身不受其他影响；删除不可撤销。
- **子任务与父卡自治派发**：任务可以有子任务——在详情页新建子任务（表单以父任务的工作区、模式、权限和模型为起点，每一项都可覆盖），或把一个还没有父任务的现有任务关联为子任务；子任务不在运行中时也可以解除关联。父子关系的准入由 Host 判定：父任务必须存在且在看板上、任务不能挂到自己的后代之下、树的深度不得超过配置的 `maxSubtaskDepth`（默认 1 层，最大 3 层）。执行一张卡只为这张卡开一个会话，不为它的子任务开任何会话；直接点某张子卡执行也是同一件事：它自己就是这次运行的 root，即使它有父卡、自己也有子任务，也不会展开。已在「完成」列的子任务不在这次的派发集合里，因此把子任务逐个做完再执行父卡只花一个会话，而不是整棵树重来；需要重新派发就把它移回「待办」列。看板会标注父任务与子任务卡片，详情页列出直接子任务并说明一次执行会怎么做，顶栏提供一键隐藏子任务。
- **父卡自治派发与子卡记账**：点击一张带未完成子任务的卡，只开这张卡自己的会话，别的都不开。这次执行强制使用看板配置的 `parentDispatchPreset`（默认 `liangshen`，梁神模式由 `packages/dsh-liangshen` 提供），卡片自己存的 Agent 预设绝不被改写，session 复用被跳过、新开一个会话；部署没有注册配置的预设或该预设不可用时失败关闭，卡片上写明预设 id 与缺失或不可用的原因。使用默认 `liangshen` 且部署运行 legacy Agent Teams 那一代时同样失败关闭——该预设在那里无法编排，只会停下来等人回复，而无人值守的运行等不到回复：这次执行在任何会话存在之前就被拒绝，卡片上写明出口。改选其他可用预设时不套用这项仅针对 `liangshen` 的 legacy 拒绝。启动 Prompt 会列出每张未完成子卡的标题、任务 id 与状态，说明本次不为它们开会话，并要求这个会话用 `task_board_get` 读每张子卡、用 `subagent` 按依赖顺序派发（互不依赖的可以并发）、完工前用 `task_board_manage({action:'record-external-outcome'})` 把结论一次性写回。会话没有回填的结论由 Host 在父卡自身运行结束时补上：仍未回填的未完成子卡继承这次运行的判定，记为一条 external 记录，发起方写作 `parent-run:<父卡 id>`，原因说明本卡未单独开会话执行、结论继承自父卡运行。这次回填幂等，父卡判定为 cancelled 时不写。没有未完成子任务的卡不受影响。
- **项目分区（issue #1536）**：看板头部新增项目下拉，选项来自当前部署的 DSH 工作区——「全部项目」加每个已注册项目。选定项目后各列只显示钉在该项目上的任务，未钉工作区的任务只在「全部项目」下可见；在某个项目下打开「新建任务」会把该项目预选为任务工作区，「新建项目…」则用与 GUI「添加项目」相同的运行时接口把宿主目录注册为项目。未选项目而创建的根任务——无论来自表单还是看板的 agent 工具——继承创建它的会话所在的工作区；仍未钉住工作区的卡片在部署最近使用的工作区里执行，而不是落到宿主自身的工作目录。
- **粘贴文本 AI 解析（issue #1540）**：新建任务表单可以把从别处复制的一段话交给模型，整理成标题、描述和执行 Prompt。模型取当前部署已配置的模型（与任务「模型」下拉同一份列表，默认选中第一项），调用在宿主侧完成，走看板既有的回环与同源校验，预算 45 秒并支持取消。解析结果只填进表单：不提交就不会创建任务，解析失败也不会改动你已经输入的内容。
- **可折叠的任务表单**：新建/复制/子任务对话框把配置分成可折叠区域——任务内容默认展开，其后依次是标签、执行设置、运行方式、交接与续跑、定时运行——每个折叠区域都保留一行当前值摘要，因此对话框不需要滚动条（正文仍保留极矮窗口下的溢出兜底）。Agent 预设字段更名为「Agent 预设」，把部署内置预设以本地化名称列出，并附上任何用户预设；默认的「继承」选项会写明未钉住时真正使用的预设。
- **卡片附件（issue #1979）**：一张卡片最多带八个文件或图片。新建与编辑表单支持三种加入方式——拖放、粘贴、文件选择器；选中的文件在保存卡片之前只是一份本地预览：上传发生在保存时，因此被放弃的卡片不会在存储里留下对象。拖放区可聚焦、可用键盘操作，保存进行期间移除按钮禁用。图片按位图图片存储，随执行以 Prompt 的图片部件下发，位置在文字部件之后；其余文件按原样存储，以只读路径进入执行会话，并写在独立于交接引用的附件小节里。卡片只保存**元数据**——类型、存储标识、名称、大小、媒体类型、精确字节的摘要，以及图片的像素尺寸——绝不保存字节、base64 或 data URL。展示名称始终是一行规范形、不含任何路径部分，因此既不会破坏 Prompt，也不会指向某个目录。账本提交附件之前，Host 会拿官方附件存储证明这条声明：图片读回比对，文件流式读取并重算摘要，存储无法证明的引用会让整个动作被拒绝，因此伪造的客户端声明不会成为已存事实。每次执行都会重新解析附件；声明不支持图片的路由会在 Prompt 入队之前拒绝这次运行。看板的限额是每卡 8 个附件、单附件 10 MiB、每卡合计 32 MiB；部署自身的附件存储更严格时（含每条消息的图片预算）会下调公布的上限，Host 在写入卡片与执行解析两处都强制该预算。同一个存储对象只被认领一次：同一份内容不会在一张卡上出现两次。 上传还会在 Host 登记一张暂存票据，并在 `attachment` 旁返回它的 `stagedId`（此时卡片尚未提交）；经校验的建卡或更新动作可以用 `attach: [stagedId, ...]` 把这些票据原子认领进卡片。同一暂存票据只能被一张卡认领（同一卡片携带自己已认领票据重复保存是幂等的），未认领票据 24 小时后过期，而重复、未知、过期或已被其他卡认领的票据 id 会以 HTTP 400 拒绝整个动作且不产生任何改动。在未经校验路径携带 `attachments` 或 `attach` 的动作都会被拒绝，因此自动补位绝不可能在附件提交前启动卡片。
- **Host 权威账本**：任务、计划和执行记录存于 `$DSH_HOME/task-board/ledger-v2.json`；浏览器动作只有经 Host 确认后才成为 UI 状态。
- **有界执行历史**：每个任务只保留最近 20 条执行记录；新运行开始时截掉最旧的记录，使账本大小与每次写入成本不随任务历史无限增长。
- **真实执行**：手动运行和定时运行共用 Host runner，默认新建独立会话、重命名、应用 agent 预设和 `/permission <id>`，以 queue 模式发送任务 Prompt 执行普通单回合对话，并按该回合结果结算。
- **任务思考强度**：所选模型在 Host 模型目录中声明支持的思考档位时，任务模型选择器提供思考强度下拉框。留空沿用模型/宿主默认值，只提供该模型声明的档位。任务保存该选择，并在选择执行模型时应用，包括复用已有会话的执行。
- **可选会话复用**：任务可选择在上一执行会话中继续（issue #1419）。仅当该会话空闲、仍在运行时会话名册中、且未被归档（issue #2068）时才复用——Host 会重新应用钉住的权限与模型再以 queue 模式发送 Prompt，会话标题与历史保持不变；否则照旧新建会话，因此名册未知、会话正忙、或该会话已被用户归档都不会阻塞定时运行。名册与归档集的读取就发生在这次启动本身，所以长期空闲的看板会复用一个一直空闲的会话，而不是因为缓存过期而拒绝它。
- **已有队列恢复（`resumeQueue`，生产自动触发）**：Host 在启动恢复首轮轮询（`start()` → `schedulePoll()`）和后续每次会话轮询（`pollSessions`）的 `reconcileExecutions` 中自动处理仍 `pending` 的 open execution：先用 `inspect` 读取会话历史——若已存在可结算的旧 `turn/end` 直接结算且绝不提前唤醒；若历史不可读则保持原有连续不可读 24 轮判失败的语义，期间从不触发队列恢复；只有历史干净返回 `pending` 且当轮名册显示会话空闲（`running: false`）时才进入队列恢复（`reconcileStalledQueue` → `HostExecutionRunner.resumeQueue`，把当轮名册 `sessions` 直接传给恢复检查，不重复 `session/list`）。恢复前经 `session/projections` 读 `inbox`（不激活 Agent），仅在已有 pending inbox 且执行器空闲时调用 `session/resumeQueue`（冷普通会话由宿主的 `resumeQueue` 自行恢复并唤醒，不重复插入消息）。节流按 `executionId` 记录（`queueResumeInFlight` / `queueResumeAttempted`）：`in-flight` 期间跳过并发轮询；一旦唤醒 RPC 成功、或实际的 `session/resumeQueue` 调用失败或被拒，后续轮询只以 `wake: false` 复查 inbox（`inbox-pending` 保持标记，`queue-empty` 或名册 `running` 清标记，复查时 `not-found`/`inbox-unavailable`/`precheck-failed` 保持标记），执行结算或不再 pending 时也清标记，使未来新的停滞能再次恢复。实际唤醒失败或被业务拒绝（如 `session/agent-busy`）只记一次错误日志并保留已尝试标记，卡片保持 `pending`/`running`，绝不把执行误结算为失败；在尚未尝试唤醒前发生的预检瞬时失败（`session/list` 或 `session/projections` 抛错返回 `precheck-failed`）不置已尝试标记，下一轮轮询会重试。新建启动、复用启动与 `followUp` 只投递新 Prompt（`session/prompt` queue 模式），在新旧宿主上都不额外调用 `resumeQueue`。空内容 `session/prompt`（`content: []`）是失败回合的 retry continuation，在 pending 用户队列上会被宿主以 `session/agent-busy` 拒绝，因此队列恢复绝不使用它、也不插入任何新消息。旧宿主的 `session/resumeQueue` 端点缺席（`invocation-unavailable`、`definition-unavailable`、`method-unavailable` 及 `gateway/` 前缀形式）时，`resumeQueue` 返回 `{ resumed: false, reason: 'unsupported' }`，在 runner 上缓存 `resumeQueueEndpointAbsent`，后续每次轮询都在 `list`/`projections` 预检与唤醒 RPC 之前直接短路，不打错误日志、不置已尝试标记，卡片保持 `pending`/`running` 留在其原有队列。
- **空闲时停止会话轮询（issue #1821）**：只有当看板确实有需要名册裁决的事情时，Host 才读取 DSH 会话名册——存在待核对的执行，或运行列里有一张卡片（它的结果可能来自本进程没观测到的结算）。空看板、没有运行中卡片、没有未结算执行、也没有已启用计划时不轮询任何东西，因此空闲的 Host 不再按固定心跳重建每一条持久化会话行（字符串转换、对象分配、每条记录一次 stat）。有工作时按配置项 `sessionPollSeconds` 的节奏轮询；读取失败或名册仍未知时按翻倍延迟退避，上限一分钟，因此会话树故障时不会被按轮询间隔反复冲击。
- **钉子失败即关闭**：工作区缺失、预设缺失或损坏、权限命令被拒绝时，任务 Prompt 不会发送。
- **Host 调度器**：5 段 cron 支持 `*`、`*/n`、范围、逗号列表和周日 `0/7`。每条规则携带自己的 IANA 时区（默认跟随 Host 时区），日期/星期遵循 Vixie 语义：两个字段都受限时为 OR，其余组合为 AND。夏令时切换处的墙上时间空洞会被跳过，重复出现的歧义时刻只触发一次并取更早者。规则有两种计划：循环 cron（可设次数上限，支持不限、1、2 或任意正整数）或在未来某一时刻只执行一次的单次计划；Host 只统计它真正开启的执行，达到上限或单次已执行的规则会在账本里自行停止，而不是等被执行的工作去关掉它。
- **确定性恢复**：已有 session id 的 running execution 在重启后继续观察；没有 session id 的启动中断会取消且不会重发。
- **实时同步**：变更返回完整 revision snapshot；SSE 只提示 revision、scheduler 与 power 变化。镜像的重读入口共有五个：变更帧（revision 前进）、连接建立或重建（`EventSource.onopen`）、页面恢复可见、流报错（`EventSource.onerror`，按 `STREAM_ERROR_NOTIFY_MS` 节流）、以及镜像里仍有未结算执行时的一次有界校验读取（`src/client/pending-verify.ts`，`PENDING_VERIFICATION_MS` 15 秒，最后一条执行结算即停止）。连接可以保持打开却不再投递，此时既没有 `onerror` 也没有帧，所以帧无法从浏览器侧被验证。无未结算执行的空闲看板零读取。
- **可选空闲睡眠保护**：默认关闭；开启后覆盖全部运行中的 DSH 会话、已启用且未归档的任务计划和未知会话状态。
- **系统提示词注入**：Host 通过 `SystemPrompt.section` 注册 order 200 的 `plugin:task-board` 段；任务看板设置可单独关闭声明而不关闭看板。该提示也会提醒 agent 在最终回复前收尾可见的 `todo_write` 计划列表。
- **Agent 工具**：每个会话都可使用八个面向模型的工具（`task_board_list`、`task_board_get`、`task_board_create`、`task_board_update`、`task_board_set_parent`、`task_board_run`、`task_board_manage`、`task_board_schedule`），它们驱动与浏览器完全相同的 Host 账本，因此 agent 可以在对话里列出看板、创建子任务、关联或解除关联、执行一张卡片、把卡片移到任意列（含不经执行直接声明完成、失败或进行中）、归档/恢复/删除卡片、对看板已无法观察的卡片强制结算，以及为卡片配置 cron 计划。
- **Host 之外完成的执行结果（issue #1826）**：不由本 Host 执行的工作——例如在 DSH 之外用各自模型工作的 Codex、Claude Code——可以登记成一次真实执行，而不是只改一列。`task_board_manage(action: 'record-external-outcome', result: 'succeeded'|'failed', initiatedBy: <完成者>)` 会追加一条 execution 记录，带上判定、完成者与可选摘要；终态列由这条记录推导，与 Host 结算走同一条规则（`core/tasks.ts` 的 `settledStatus`）。该记录带 `external` 标记、永远不带 session，并在卡片仍有未结算 execution 时被拒绝（本 Host 正在执行时它才是唯一权威），归档卡片同样拒绝。`running` 与 `cancelled` 不能这样登记：它们只属于 Host。手工 `move-done`/`move-failed` 仍然可用，也仍然只写列——区别在于这一条会留下记录，因此列与执行历史永远不会脱节。

- **外部提供方扩展**：看板通过统一提供方契约挂载四个官方伴生扩展——GitHub Issues 同步（`@linxin666/dsh-client-ui-task-board-github`，默认开启，见[扩展包 README](../dsh-task-board-github/README.zh.md)）、云端团队协作（`@linxin666/dsh-client-ui-task-board-team`，见[扩展包 README](../dsh-task-board-team/README.zh.md)）、手机远端面（`@linxin666/dsh-task-board-remote`，见[扩展包 README](../dsh-task-board-remote/README.zh.md)）与 SSH 远端执行（`@linxin666/dsh-client-ui-task-board-ssh`，见[扩展包 README](../dsh-task-board-ssh/README.zh.md)）。带 GUI 设置的扩展在安装后将各自的配置区块渲染在本插件自己的设置卡内。

## 架构与协议

看板视图在首次打开时渲染，关闭后重新打开会保留本地视图状态。Host 同步、调度和执行独立于视图持续运行。

- `src/index.ts` 通过官方 `@deepseek-ai/dsh-api-gateway`、`@deepseek-ai/dsh-workspace` 与 `@deepseek-ai/dsh-host-webserver` SDK 挂载 Host 服务。
- `src/host-ledger.ts` 串行动作，并用临时文件加原子 rename 持久化 `{ schemaVersion: 7, revision, tasks, scheduler, recentRequests }`。
- `src/host-service.ts` 负责调度触发武装（按账本最近的到期时刻武装单个定时器，宿主未提供 `timer` 服务时回退到进程定时器）、错过触发跳过、runner 启动、重启对账和电源保护理由；次数预算由账本自己执行，因此单次计划或已用尽上限的循环规则绝不会被第二次开启。
- `src/client/native-panel.tsx` 注册看板的侧栏行与中栏页面（官方 `sidebar.panellist` 列表座位与 keyed `main` 座位），并维护与 ssh 面板的中栏互斥协议。
- `src/client/host-api.ts` 单次导入旧浏览器数据、提交幂等动作，并把 Host snapshot 当作唯一已确认 UI 状态。
- 同源接口为 `GET /api/task-board/state`、`GET /api/task-board/events` 和 `POST /api/task-board/action`。
- 所有接口都要求浏览器认证。在看板自己的围栏下，这体现为浏览器同源标记：`sec-fetch-site: same-origin`、`Origin` 头，或 Host 的 `dsh-auth-*` 浏览器认证 cookie。最后一种是 DSH 桌面版到达看板的方式：它从 `dsh-app://app/` 提供 Web GUI，并自行转发该页面的请求，转发时删掉 `Origin` 与 `sec-fetch-site`，改为附上启动时用 Host 启动链接换来的、与 authority 绑定的 cookie。直接访问只允许 DSH loopback origin。由 DSH 自己经可信反向代理或 Ingress 提供服务的部署，改由 Host 的 `connection` 服务放行：它执行自己的 Host/Origin 围栏并校验签名浏览器会话，再把请求交给看板；DSH 不负责前置的同机认证反向代理，仍必须使用显式 Host 白名单和服务端注入 token；部署自己的隧道拨的是本机回环上游时，也可以改为打开 `trustForwardedProxy`（见「配置」），该形态仅凭同源标记即可通过。POST 还必须为 JSON。普通动作上限 64 KiB，导入上限 2 MiB。action 联合中没有命令、可执行路径、shell 文本或任意参数字段。

## Agent 工具

看板不止能从界面操作，也能从对话里操作。每个工具都驱动同一个 Host 账本，因此在界面创建的任务对 agent 立即可见，反之亦然；界面遵守的每一道门禁在这里同样生效。工具面跟随 `enabled` 开关：看板关闭时不响应任何工具调用；运行时不提供工具注册表的部署仍会正常挂载看板，界面不受影响。

- `task_board_list`：按列、父任务、仅根任务、标签、自由文本与归档状态筛选卡片，并返回看板摘要——revision、时区、子任务深度上限、会话默认权限与各列计数。每行默认保留完整卡片摘要；宽查询可以传 includeDescription:false、includeLatestExecution:false，或用 fields 指定顶层任务字段白名单，让长正文与执行错误或摘要全文不进入响应。limit 仍先统计全部命中卡片，再截取返回的行数。
- `task_board_get`：读取单张卡片；默认返回完整详情——Prompt、描述、标签、父任务链接、直接子任务、执行目标、计划、权限门状态，以及最近十次执行（含会话 id、发起方与结果）。大卡片可以用 includePrompt:false、includeDescription:false、includeSubtasks:false、includeExecutions:false、includeLatestExecution:false，或用 fields 指定顶层任务字段白名单来裁剪；同时提供时 include 开关仍会隐藏对应分区，未知字段名会被拒绝。
- `task_board_create`：创建任务；带 `parentId` 时创建子任务。未单独设置的执行目标继承父任务，并受部署的子任务深度上限约束。
- `task_board_update`：修改内容、标签与执行目标；空字符串清除某个目标，空标签数组清除全部标签。
- `task_board_set_parent`：把现有卡片挂到某个父任务下，或用空 parentId 解除关联。
- `task_board_run`：立即执行一张卡片（可选择重跑已结算的卡片），只开这张卡自己的会话：Host 不为它的子任务开会话，带未完成子任务的卡会被告知要派发哪些子卡；会消耗真实 API 额度，且未确认的高于默认权限的绑定会以 `confirmation-required` 被拒绝。响应默认最多等待 10 秒让 Host 把本地执行绑定到会话，绑定后会在 started 中返回非空 sessionId；waitForSessionMs 可调整这段等待（0 立即返回，最大 60000），到截止时间仍未绑定的执行会带上 sessionPending:true 与 executionId，之后可用 task_board_get 读取，无需反复轮询。
- `task_board_manage`：把卡片移到任意列——只写列、绝不伪造执行记录，因此待规划/待办用于规划、已完成/已失败用于声明工作在受追踪的执行之外结束、进行中用于表示工作正在进行但没有会话；真正有未结算执行的卡片会拒绝移动直到结算——归档或恢复、删除，或对看板已无法观察的运行中卡片强制结算（记为 cancelled 并记录调用者原因，卡片回到待办），同样受 Host 的运行中子任务与父子关系护栏约束。 移动集合包含对应「待验收」列的 `move-review`，`task_board_list` 的筛选与计数也接受 `status: "review"`。
- `task_board_schedule`：启用、修改或关闭卡片的计划——循环 cron（可选 `maxRuns` 上限，传 `0` 清空回不限次）或在 `at`（epoch 毫秒）指定时刻只执行一次的单次计划——包括其 IANA 时区（`timeZone` 传空字符串即清除，回退到 Host 时区）。

这里刻意没有「确认权限」工具：该门禁存在的意义就是由人工放行高于默认值的权限，若 agent 能自行盖章，这道门就形同虚设。遇到 `confirmation-required` 的 agent 应当请用户在界面确认该卡片。工具调用带归属：执行会把发起会话记为 initiator，创建/更新则会把发起会话写进续接卡片快照。

## 安装

安装聚合包或单独安装本包，然后重启 `dsh web`：

```sh
dsh plugin --profile web add @linxin666/dsh-client-ui-task-board@latest
```

本地开发安装：

```sh
git clone https://github.com/zhu1090093659/dsh-web.git
cd dsh-web
pnpm run deps:install
pnpm build
dsh plugin --profile web add link:$(pwd)/packages/dsh-task-board
```

## 配置

本插件的设置卡把选项组织成可折叠的分区——基础、新建卡片默认值，以及已安装的提供方扩展贡献的分区（如 GitHub Issues、Team Hub 与 SSH 远端执行）。每个分区默认折叠。改动即时生效：点选的选项立刻写入，输入的值在停止输入、按 Enter 或离开输入框时写入；按 Escape 恢复已保存的值。

| 键 | 默认值 | 行为 |
| --- | --- | --- |
| `enabled` | `true` | 启用 Host 服务与浏览器看板。 |
| `announceToAgent` | `false` | 按需开启：开启后向 agent 系统提示加入任务看板说明。 |
| `preventIdleSleep` | `false` | 存在运行中的 DSH 会话、已启用计划或未知会话状态时，持有一个系统空闲睡眠断言。 |
| `trustedProxyHosts` | `[]` | 仅通过已认证 loopback 反向代理路径接受的规范 `host[:port]` authority 白名单。 |
| `proxyTokenEnv` | `DSH_TASK_BOARD_PROXY_TOKEN` | 保存反向代理 token 的环境变量名；token 本身不会写入插件配置。 |
| `trustForwardedProxy` | `false` | 放行落在本机回环上游的被转发请求——也就是你自己的反向代理或隧道拨 `127.0.0.1:<端口>` 时产生的形态——且仍以浏览器同源标记为前提。关闭时一切被转发请求都判为远程（issue #1906）；开启后显式 `sec-fetch-site: cross-site` 标记照旧拒绝，上面那条 token 白名单反代路径不变。volatile：每次请求实时读取，改动无需重启即对下一次请求生效。 |
| `sessionDefaultPermission` | 跟随宿主 | 权限确认门的显式基线。未设置时跟随宿主自己的默认权限预设（DSH 新会话的起始权限），部署不提供权限目录时回退 `read-only`。卡片有效权限（交接包或钉住字段）高于该基线时，运行前必须经人工确认；cron 拒绝调度待确认卡片。 |
| `maxSubtaskDepth` | `1` | 子任务深度上限，1 到 3。取 1 时一个任务只能有一层子任务，子任务不能再创建或关联子任务。它只决定一张卡下面能挂多深：执行一张卡只开它自己的一个会话、子任务由它自己派发，所以层级深浅不改变一次执行开几个会话。 |
| `sessionPollSeconds` | `5` | 看板有需要核对的事情（运行中的卡片或未结算执行）时，Host 重新读取 DSH 会话名册的间隔秒数。两者都没有的空闲看板完全不轮询。取值 1 到 300；间隔越短结算越快、Host 负载越高。 |
| `parentDispatchPreset` | `liangshen` | 父卡还有未完成子任务时强制使用的 Agent 预设。卡片自身保存的预设不被改写，会话复用被跳过，每次启动读取，因此 volatile 修改对下一次执行生效。留空回退为 `liangshen`。预设缺失或不可用时失败关闭，并在卡片上写明预设 id 与原因；legacy Agent Teams 拒绝只在所选预设为 `liangshen` 时适用。 |
| `runLaunchWidth` | `3` | 同一刻最多几个执行被准入启动，1 到 16。它只在多张卡片同时要执行时起作用——手动执行、重新执行与到点定时一样：这么多个执行会创建会话并把 Prompt 入队，其余排队等待（队列在多次运行之间轮转、同一次运行内 FIFO）。单卡执行只开一个会话，所以这个值不改变单次运行的形态。默认值取自本仓「重型实施子代理并发 ≤ 3」的实测纪律。每次准入时读取，修改只影响尚未入列的启动。 |
| `spendBudgetTokens` | `0` | 看板派活的每日 token 上限。`0` 表示不设闸，此时看板不读任何账本、也不做任何计数。计量单位是 token，因为使用账本只对 DeepSeek 官方路由计价，其他路由恒为 0。口径是 usage 账本按本地日期分桶的用量：当天已达上限时，手动执行与重新执行被拒绝，调用方拿到的拒绝原因就是这条文本；到点的定时执行把拒绝写进调度错误并跳过本次触发，不消耗计划次数，因此调高上限或跨过本地零点后下一次触发照常执行。每次闸门判定都重新读取，改完即时生效、无需重启。 |
| `sharedBoardProjectDir` | `''`（关闭） | 在其中存放只含团队共享卡片字段的 `.dsh/boards.json` 的项目目录。非 volatile，插件启动时读取；留空不启用共享文件同步。 |
| `cardDefaultMode` | `''`（无默认值） | 新建卡片起始的 agent 预设。留空不钉住任何值，卡片照旧跟随部署默认预设。 |
| `cardDefaultPermission` | `''`（无默认值） | 新建卡片起始的权限。它可以高于会话权限基线：它只是预填，高于基线的绑定仍需人工确认后才能运行。 |
| `cardDefaultModel` | `''`（无默认值） | 新建卡片起始的执行模型（`provider/model`）。留空不钉住任何值，并使 `cardDefaultReasoningEffort` 失效。 |
| `cardDefaultReasoningEffort` | `''`（无默认值） | 新建卡片起始的思考档位，仅在卡片最终模型就是配置的 `cardDefaultModel` 时生效；自己选了模型的调用方不借用任何默认档位。 |

四个新建卡片默认值都默认空，且都是 volatile：改动无需重启即生效，既作用于之后新建的卡片，也作用于已经打开的页面（无需刷新，新建对话框就会用上刚保存的值）；留空不钉住任何值，因此完全不配置它们的部署创建卡片的行为与今天一致。新卡片的每个执行目标按同一顺序取值——新建对话框里的显式选择优先于从源卡带过来的值（复制卡片沿用源卡已钉住的值，新建子任务沿用父卡的），后者优先于看板默认值——而父卡的权限永不参与。这四个默认值都不会放松权限确认门：高于会话基线的默认权限只是预填，卡片仍要等人工确认后才能运行。

浏览器直接访问仍限制为 DSH loopback origin。由 DSH 自己经可信反向代理或 Ingress 提供服务的部署（例如 TLS 在边缘终结、`dsh web --trusted-host dsh.example.internal`）无需看板侧配置：路由桥接 Host 的 `connection` 服务，该服务接受的 Host/Origin 围栏与签名 `dsh-auth-*` 浏览器会话即放行请求，被它拒绝的请求仍要过看板自己的围栏。这条路径不会给未持有 Host 签发会话的浏览器任何额外能力，也与下面两项配置无关。

若使用同机认证反向代理，应让 DSH Web 绑定 loopback，配置 `trustedProxyHosts`，在 `proxyTokenEnv` 指定的环境变量中放置高熵 token，并让代理在完成认证后替换（不能透传客户端提供的）`X-Dsh-Task-Board-Proxy-Token`。代理 Host 必须在白名单内，浏览器 `Origin` 必须与其 authority 相同。修改这些 composition 级代理设置后需重启 Host。

另一种形态是运维自己的隧道或反向代理转发到本机的请求。打开 `trustForwardedProxy` 后，携带转发头且落在回环上游（回环套接字与回环 Host）的请求仅凭浏览器同源标记即可通过；显式 `sec-fetch-site: cross-site` 标记照旧拒绝，经并非拨向本机的代理而来的请求仍判为远程。该开关是 volatile、按请求读取，改动对下一次请求生效；只有你自己运行那一跳时才打开它，因为不归你控制的代理可以替你伪造这些标记。

macOS 后端启动 `/usr/bin/caffeinate -i -w <host-pid>`，绝不请求 `-d`。Windows 后端从 `SystemRoot` 启动绝对路径的 Windows PowerShell，固定 helper 只请求 `ES_CONTINUOUS | ES_SYSTEM_REQUIRED`；不请求 `ES_DISPLAY_REQUIRED`，不修改电源计划，也不需要管理员权限。Linux 后端只从 `/usr/bin/systemd-inhibit` 或 `/bin/systemd-inhibit` 启动 systemd-logind `idle` block inhibitor，不请求 `sleep`、`handle-lid-switch` 或显示器/屏保 inhibitor；没有 systemd-logind 时显示 `unsupported` 或可见错误，不启动桌面环境专用替代命令。其他平台报告 `unsupported`。

## 数据存储与迁移

- 权威账本文件固定为 `$DSH_HOME/task-board/ledger-v2.json`（文件名为历史沿用）；当前文档 schema 为 v7，更旧的文档（v2/v3/v4/v5/v6）会在下一次 Host 启动时逐字段无损迁移并原地写回。POSIX 新文件权限为 `0600`；Windows 继承用户目录 ACL。
- v6 增加调度计划类型与次数预算，v7 增加卡片附件元数据（`attachments`）。两者都是增量式的：该字段出现之前写入的卡片行为完全不变；非法的附件列表逐条修复（丢弃不可用条目，并应用数量与字节上限），而不是丢掉整行任务。旧版浏览器 import **不接受**附件：v1 导出从不携带附件，因此声称携带附件的文档会被拒绝，而不是绕过存储校验进入账本。
- 历史遗留的目标运行与任务验收字段（任务行上的 `goalRun`、`skipVerification`，以及历史 schema v5 在执行记录上引入的 `verification` 块）已移除，账本 schema 保持 v7 不变：加载旧数据时忽略并丢弃这些字段、不再写回，绝不因此拒绝整行，卡片与历史执行记录保持完整可用。
- v2 到 v3 迁移失败（任务行结构非法）时失败关闭并报出明确错误，原文件保持不动；绝不静默以空账本重启。损坏或未知 schema 的文件会移动到防碰撞的 `ledger-v2.json.corrupt-*` 名称，Host 以空账本和可见 scheduler 错误启动，不覆盖损坏字节。
- 每个 origin 首次加载新版页面时，按稳定 source id 和 request id 导入 `dsh.taskBoard.v1`。任务按 id 合并，浏览器端严格较新的顶层字段优先，时间戳相同时保留 Host 字段，执行记录按 execution id 合并。
- 最近 256 个 request id 与动作的 SHA-256 指纹会随账本持久化，因此 Host 重启后的变更重试仍保持幂等，且不会复制完整动作载荷。
- 外部结果 execution 记录只新增一个可选布尔字段（`external`）。该字段出现之前写入的账本没有它，读取时既不会凭空补写、也不会把「没有该字段」当成外部执行，因此旧文档原样读回；非布尔值会被丢弃，不会被当成可信来源标记。无需升级 schema，因为既有行中该字段一律缺席。
- 任务标签是任务行上的可选 `tags` 字段（`{ name, promptPrefix? }[]`），无需 bump schema：不含该字段的 v3 文档原样加载，非法的标签列表逐条修复（丢弃空名、重复项与超长名，并封顶数量），而不是丢掉整行任务。
- 只有导入成功并经 Host 确认后，`dsh.taskBoard.v2.hostImported` 才保存当前 Host 账本 generation；新建或损坏恢复出的新 generation 会再次接收保留的 v1 数据。v1 localStorage 原值保持不变，作为只读回退备份。
- 同一时间只有一个 Host 进程能通过 `$DSH_HOME/task-board/ledger-v2.lock` 持有任务看板账本目录；第二个使用同一 DSH home 的 Host 会失败关闭，不并发写账本。

- 增量卡片与看板字段沿用账本 schema v7、不升版本号：可选的 `lastReply`、`needsYou`、`movedAt`、`order`、`error`、`trackedSessionId`、`tracked` 以及账本根级 `parallel`（仅在大于 0 时写入）在加载时逐字段归一化修复；这些字段出现之前写入的账本原样加载。

## 安全模型

- 插件仍处在 DSH Web 既有部署与网络边界内，不返回宽松 CORS 头。state、action 与 SSE 共用同一访问栅栏；裸本地命令行请求不会被当作浏览器请求接受。部署提供 Host 的 `connection` 服务时，围栏只放行该服务已认证的请求——它的 Host/Origin 围栏加签名 `dsh-auth-*` 浏览器会话——其余请求继续走看板自己的 loopback 与 token 判定。除此之外，围栏拒绝一切被转发请求；除非打开 `trustForwardedProxy`，即使打开，也只有落在本机回环上游、且不带跨站标记的那种被转发形态被放行。
- 所有变更载荷使用严格、版本化的判别联合；浏览器不能写入 scheduler 独占时间戳或 execution 结果。
- 工作区、预设、权限、cron、任务状态和导入记录都会在 Host 再校验。
- 卡片有效权限高于配置的会话默认值时进入待确认状态：人工确认该确切绑定之前，Host 拒绝手动执行与 cron 触发；变更钉住权限或交接包会清除确认（封死先确认后替换的提权路径）。
- 任务 Prompt 是发给 DSH agent 会话的数据。协议不接受 shell 命令、PowerShell 正文、可执行路径或可配置 helper 参数。
- 任务标签与 Prompt 同属客户端断言，并走同一条受门禁的动作通道：协议层拒绝空标签名、未知键、超过八个标签以及超长的标签名或执行提示。标签的执行提示会做分隔符转义（无法伪造续接卡片的来源声明标记），且注入位置在该来源声明包裹之外。
- 附件元数据同属客户端断言，而 Host 不相信它：动作携带的每个附件都会在账本提交前从官方附件存储读回核对（图片逐字段比对、并核对摘要与存储自己的展示名称，文件流式读取并重算摘要），存储无法证明的引用会让动作被拒绝。上传路由按请求流的**实际**字节计量，超限的请求体被拒绝——被拒的上传不会进入账本，而存储 SDK 不保证已写入后端的部分对象被清理，因此看板不承诺这样的清理。图片读取路由只服务于本看板某张卡片引用过的对象，未被引用的标识读不出来。
- 子任务父子关系由 Host 而非浏览器判定：父任务必须存在且在看板上、任务不能挂到自己的后代之下、结果深度不得超过 `maxSubtaskDepth`。权限门只看被运行的那张卡自身解析出的绑定：子卡自己钉住的未确认高权限不再拦住父卡，因为父卡根本不为它开会话；子卡自行执行时按祖先链解析继承的绑定，并带上该祖先的人工确认戳。绑定绝不复制到卡片上，因此解除关联不会残留一张已确认的高权限任务。
- Agent 工具面经进程内服务直达同一个 Host 账本，而不经过 HTTP 栅栏，并且不携带任何确认能力：拒绝语义、失败即关闭的钉子、深度门禁与运行中任务锁全部照旧生效，任何工具调用都无法解除高于默认权限的绑定。
- 电源 helper 使用固定可执行路径、固定参数、`shell: false`，失败后按 1、2、5、10、30 秒有界退避。Linux helper 通过 Host stdin 生命周期退出，使 systemd inhibitor 随 Host 异常退出自动释放。

## 构建与测试

需要 Node ^24.22.3 || >= 26.13.1 及官方 NPM SDK 包；不使用 DSH 源码 checkout。

```sh
pnpm --filter @linxin666/dsh-client-ui-task-board typecheck
pnpm --filter @linxin666/dsh-client-ui-task-board test
pnpm --filter @linxin666/dsh-client-ui-task-board build
```

设置 `DSH_POWER_SMOKE=1` 可在 Windows、macOS 或 Linux 上显式启用原生 helper smoke：真实启动固定 helper、等待 ready、在清理路径释放并确认进程退出，不修改系统电源计划。Linux 会先以有界超时探测 systemd-logind；没有可用 system bus 时原生部分跳过，纯逻辑测试仍可运行。

## 手工验证

1. 挂载插件并重启 `dsh web`，打开任务看板，确认 Host 时区和电源状态可见。
2. 新建并编辑任务；刷新或打开第二个同源标签页，确认两者显示同一 Host revision。
3. 执行一个钉住工作区、预设和权限的任务；确认出现新会话，并由该会话的 `turn/end` 历史结算任务。
4. 启用一个即将到期的 cron，关闭全部浏览器页面，确认 Host 仍只创建并结算一次 execution。再把单次计划设在即将到来的时刻，确认恰好创建一次 execution 且规则显示为已结束；把循环规则的次数上限设为 2，确认第三次触发不再创建任何执行。
5. 让 Host 停止并错过一个 cron 触发点，重启后确认该次被跳过，`nextRunAt` 从当前 Host 时间向后滚动。
6. 开启 `preventIdleSleep` 并运行长任务，让显示器自动熄灭；恢复显示后确认会话继续且 execution 已结算。
7. 关闭设置并禁用所有计划，再停止 DSH，确认 helper 退出；macOS 可用 `pmset -g assertions` 辅助确认插件没有 display-sleep assertion。
8. Linux 可用 `systemd-inhibit --list` 确认只存在 `idle`/`block` 条目；显示器仍按桌面设置关闭，手动睡眠和合盖仍由系统策略处理。

## 已知限制

- Host 停止、系统睡眠或长暂停期间错过的触发点会跳过，绝不排队补跑。
- 同一任务已在运行时会跳过到期出现并滚动到下一 cron 匹配点；任务运行不并发、不排队。单次计划没有下一匹配点：因卡片正在运行或 Host 停机而错过的时刻会以「已跳过」结束该规则，绝不补跑。
- 有限次规则按调度器真正开启的执行计数，手动执行绝不消耗定时预算。任何会话存在之前就启动失败的那次会退回次数，规则因此保留下一次出现；而确实已到达会话的运行即使随后失败也计数。
- DST 采用 Host 本地墙上时钟语义：春季跳时中不存在的分钟会跳过，秋季回拨中重复的分钟不会执行第二次。
- 电源保护只阻止空闲系统睡眠，明确允许显示器睡眠与锁屏。
- 合盖、手动睡眠、休眠、关机、低电量强制睡眠和企业电源策略不在保证范围内。
- 插件不创建唤醒定时器，也不能唤醒已经睡眠的机器。
- Linux 需要 systemd-logind 及允许当前用户取得 idle block lock 的策略；容器、WSL、无 system bus 或非 systemd 系统可能显示 `unsupported` 或 `error`。桌面环境是否把 logind idle lock 与显示器空闲联动属于其自身策略，插件不请求屏保或显示器 inhibitor。
- 已启用计划会从未来触发点之前持续持锁，因此可能增加电池消耗。
- Host 执行消耗与普通 DSH agent 会话相同的 API 额度。
- 执行一张卡只开它自己一个会话，这个会话在内部用 subagent 派发未完成的子任务：子任务多的卡会消耗它派发的每个子 agent 的额度，而看板本身不为它们多开会话。没有回填结论的子卡继承父卡这次运行的判定——那是对父卡判断的记录，不是这张卡自己跑过一遍。
- Agent 工具调用由模型驱动：从对话发起的执行或定时运行同样消耗 API 额度，且 agent 可以启用一个持续触发的计划，直到被关闭或看板被关掉。
- 官方附件存储没有删除接口。从卡片移除附件、或删除卡片本身，移除的只是**元数据**：存储对象仍留在部署的附件存储里。看板既不承诺物理删除，也不为此绕路。
- 非图片附件以可读宿主路径进入执行会话，因此只有当部署的附件存储以宿主文件形式保存时，会话才能真正读到该文件。存储不给可读路径的部署会让这次运行以该原因失败，而不是悄悄丢掉附件照常执行。
- 图片附件需要接受图片输入的模型路由。看板会向官方模型服务询问这次运行真正使用的路由（卡片钉住的模型，或复用会话当前所在的路由）；声明了模态且不含图片的路由会在 Prompt 入队之前拒绝这次运行。模态读不到的路由视为未知，放行；完全解析不出路由时预检被跳过——这两种情况下官方 Host 的检查仍是兜底。

## 数据遥测

浏览器半区每个 UTC 日向 dsh-market.com 发送一次匿名安装心跳：仅含一个 localStorage 随机 ID 与本包名，无其他数据。服务端只存储该 ID 的加盐哈希，不存 IP，且只暴露聚合计数。完整契约见 [docs/telemetry.md](../../docs/telemetry.md)。
