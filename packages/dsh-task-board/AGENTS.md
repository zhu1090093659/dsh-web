# AGENTS.md — dsh-task-board

dsh Web GUI 的 Host 权威多列任务看板。任务通过真实 DSH 会话执行，浏览器只负责异步展示与提交动作。

## Host 账本、执行与调度

- 权威账本固定为 `$DSH_HOME/task-board/ledger-v2.json`（文件名为历史沿用），当前 schema 为 `{ schemaVersion: 7, revision, tasks, scheduler }`；旧 v2/v3/v4/v5/v6 文档在 Host 启动时逐字段无损迁移为 v7 写回（v4 为 `ScheduleRule.timeZone` 盖章 Host 时区，v5 曾引入现已移除的执行验收块，v6 加调度计划类型与次数预算，v7 加卡片附件元数据），迁移失败必须明确报错且保留原文件（不静默清零）；旧行残留的 `goalRun`、`skipVerification`、`verification` 字段在加载时直接忽略并丢弃，绝不拒行、不写新值、也不升级 schema；写入必须保持临时文件加原子 rename、损坏文件隔离和 revision 单调递增。
- 浏览器 `dsh.taskBoard.v1` 只用于一次性导入且必须保留；导入 marker 只能在 Host 确认后写。所有生产变更走 `protocol.ts` 的严格同源 action 协议，UI 不得先写未确认状态。
- 手动与 cron 统一走 `HostExecutionRunner`。钉住的 workspace、agent preset、permission 任一失效都在任务 Prompt 前 fail closed；未钉 workspace 且部署没有可解析的工作区时同样拒绝（原因写明「在卡片上选择工作区」，由浏览器半区按语言渲染），不把决定交给 `session.create` 的进程工作目录兜底，因此空 registry 的新部署需要先建/选工作区才能跑未钉住的卡片；默认每次 execution 创建独立会话，任务开启 `reuseSession` 后可复用上一次会话——复用条件由 `core/session-reuse.ts` 唯一裁定：上一执行已结算、该 session 仍在名册中且空闲（名册未知一律不复用）、且**该 session 不在工作区注册表的归档集里**（issue #2068：归档会话的回合在 `agent/pre-step` 就被宿主门禁拒掉、一个模型请求都不发，看板只会收到 `blocked`，所以必须改开新会话而不是继续那个会话；注册表面不报告归档集时按「未知」处理、保持既有复用行为，绝不当成空集），复用时重新应用钉住的 permission/model 再入队 Prompt，不重命名、不新建。归档被拒时 Host 日志写明卡片 id 与被跳过的 session id，避免「悄悄换新会话」无从诊断。名册与归档集都由这次启动自己读取（`reuseDecision`，`reuseSessionFor` 与 `reworkSessionFor` 共用），不沿用轮询缓存：空闲看板不轮询后，缓存的名册可能已经过期，归档更是随时可发生的用户动作。这条判定是 probe-then-act：归档集读在模型目录、preset 断言、`/permission`、`selectModel` 之前，若用户恰好在这段窗口里归档，Prompt 仍可能进归档会话，宿主门禁会以 `blocked` 结束该回合——这是残留竞态，不在本规则能消除的范围内。命令派发（`/permission`）在目标会话尚未进入内存 `ctx.agents` 时经 `sessionController.resolveAgent` 按需唤醒持久化冷会话（issue #1861），与紧随其后的 `session/selectModel`、`session/prompt` 激活策略一致。
- 会话名册只在看板确有需要名册裁决的事情时读取（issue #1821）：`HostTaskLedger.runtimeView().needsSessionState` 为真，即存在待核对的执行，或运行列里有一张卡片（其结算可能来自本进程未观测到的写入）。空看板、无运行中卡片、无未结算执行、无已启用计划时不轮询，Host 不重建持久化会话行。节奏由配置项 `sessionPollSeconds`（默认 5，1..300，volatile，范围与换算的唯一来源是 `src/core/poll-cadence.ts`）决定；一轮读不到名册（抛错或 `known: false`）按翻倍延迟退避、上限一分钟，可读即清零，因此会话树故障时不会被按轮询间隔反复冲击。该闸门刻意不查扩展注册表：提供方能力面（`TaskBoardExtensionHost`）不含任何会话能力，把扩展算进来只会削弱修复。
- 看板每次执行均为普通单回合运行：runner 应用钉住的 workspace / agent preset / `/permission` / model 后入队任务 Prompt，不派发 `/goal`，也不读取 `session/projections` 判定目标阶段，执行结算只看该回合的 `turn/end` 结果。原两级「以 `/goal` 运行」开关（`goalRunEnabled`、`TaskRecord.goalRun`）与「任务验收」子系统（`goalVerification*` 配置键、`TaskRecord.skipVerification`、`ExecutionRecord.verification`、`tools/pre-execute` 上的 `update_goal` 拦截门、裁判模型调用与证据渲染、`task_board_manage` 的 `reset-verification` 动作、验收报告 UI 与设置卡「任务验收」分区）已整体移除；理由与旧数据兼容见[移除 /goal 运行与任务验收决策](../../.agents/notes/implemented/simplification/2026-11-11-remove-task-board-goal-run-and-acceptance.md)。
- 已有队列恢复由 `reconcileExecutions`（启动恢复首轮 `start()`/`schedulePoll()` 与后续每次 `pollSessions`）生产触发：`inspect` 先读历史并优先结算可结算的旧 `turn/end`，只有干净 `pending`（非 `unreadable`）且当轮名册 `summary.running === false` 时才调 `reconcileStalledQueue` → `runner.resumeQueue(sessionId, { sessions, wake })`（复用当轮 `sessions` 不重复 `session/list`；`session/projections` 读 inbox 均不激活 Agent；冷普通会话由宿主 `resumeQueue` 自行恢复）。历史 `unreadable: true` 只走原 `noteUnreadableInspection` 24 轮上限判失败，绝不调用队列恢复。按 `executionId` 用 `queueResumeInFlight` / `queueResumeAttempted` 去重：`in-flight` 期间跳过并发；只有唤醒成功或实际的 `session/resumeQueue` 唤醒 RPC 抛错/业务拒绝（如 `session/agent-busy`）才置 `attempted`，此后轮次只传 `wake:false` 复查 inbox（`inbox-pending` 保持标记；`queue-empty`、名册 `running` 或 `unsupported` 时清 `attempted`；`not-found`/`inbox-unavailable`/`precheck-failed` 保留已有 `attempted`），执行结算或不再 pending 时也清 `attempted`；队列排空或名册 `running` 后未来新停滞可重新恢复。唤醒 RPC 抛错时经 `safeConsoleError` 记一次错误日志并保持 `attempted`，执行保持 `pending` 绝不误结算；预检（`list`/`projections`）抛错在 runner 内返回 `precheck-failed`，未尝试唤醒时不置 `attempted`、下一轮可重试。runner `resumeQueue` 仅在「已存在 pending inbox 且执行器空闲」时调 `session/resumeQueue`（`running`/`queue-empty`/`not-found`/`inbox-unavailable`/`inbox-pending` 不发唤醒 RPC）；新建启动、复用启动与 `followUp` 只投递新 prompt（`session/prompt`），新旧宿主都不额外调用 `resumeQueue`。空内容 `session/prompt`（`content: []`）只是失败回合的 retry continuation，在 pending 用户队列上会被宿主以 `session/agent-busy` 拒绝，绝不作为队列唤醒回退、绝不插入新消息。端点缺席错误（`invocation-unavailable`/`definition-unavailable`/`method-unavailable` 含 `gateway/` 前缀）使 runner 缓存 `resumeQueueEndpointAbsent = true` 并返回 `{ resumed: false, reason: 'unsupported' }`，后续调用在任何预检 RPC 之前短路（`unsupported` 不置 `attempted`，也不写错误日志）；业务拒绝原样抛出、绝不回退重发，也不写入端点缺席缓存。

- 交接包三元组在执行时覆盖普通钉住字段；有效权限高于权限基线的绑定必须先经 `confirm-permission` 动作人工确认（变更即重新武装），未确认卡片手动执行拒绝、cron 跳过并滚动 `nextRunAt`。基线取配置键 `sessionDefaultPermission`；未设置时跟随宿主自己的默认权限预设（可选服务 `permissionPresets` 的 `catalog().defaultPreset`，即 DSH 新会话的起始权限），按次实时读取，因此宿主设置变更无需重挂载即生效；部署不提供该服务、或它的默认值不是三种沙箱模式之一（如仅限当前会话的 `auto`）时回退 `read-only`。
- cron 使用规则自身的 IANA 时区（`ScheduleRule.timeZone`，缺省跟随 Host 时区）：墙上时间由 `core/schedule.ts` 经 `Intl.DateTimeFormat` 在目标时区解析，夏令时空洞跳过、重复时刻取更早者；日期/星期遵循 Vixie 语义（两个字段都受限为 OR，其余组合为 AND）。账本 schema v4 迁移把 Host 时区盖到未存时区的规则上，使既有规则的触发时刻不随 `TZ` 变化移动。Host 首启或长暂停后的过期出现全部跳过；同任务 running 时不排队、不并发，只滚动下一触发点。
- 调度规则有两种计划（`ScheduleRule.mode`）：`cron` 为循环（`cron` 表达式 + 可选 `maxRuns` 上限，缺省不限次），`once` 为单次（`at` 一个未来时刻，隐含预算 1，不写 cron）。预算由账本内部唯一写入者执行：`openScheduled` 对已用尽的规则拒绝开启，并在同一笔原子提交里把 `runCount` 加一；已到达上限或一次性执行后规则自行 `enabled=false` 并记 `endedReason`，不依赖执行 agent 自关闭。计次只按调度器真正开启的执行（人工执行不消耗、失败不自动补跑）；权限未确认、卡片 running、计划无可达时刻、停机错过时刻都不消耗次数，只记 `skippedReason` 或终态 `endedReason`（一次性错过即 `missed` 终态、不补跑）。重新启用已停止的规则或切换计划类型会重置预算，编辑在跑规则的表达式/时区/上限保留已消耗计数。详情页与新建对话框提供计划类型、带时区时刻、次数上限、已执行/剩余与结束状态，并提供显式取消。
- 重启恢复时，有 session id 的 running execution 继续观察（并在 `inspect` 排除可结算 `turn/end` 后按上一条规则恢复其已有 pending inbox，绝不重发任务 prompt）；无 session id 的启动中断标为 cancelled，禁止自动重发。启动恢复与每次会话轮询都会先折叠已可裁决的运行：历史账本里残留的团队执行按 Lead 判定收口，成员全部结算的父子链一并终结（幂等，已折叠的运行不再写入）。会话历史读不到的 execution 不再等同「仍在进行」：名册已判定该会话空闲后仍连续读不到历史达到上限（24 次轮询，约 2 分钟）即带原因判失败，避免无限 pending 把卡片永久留在运行列。
- 子任务层级由 Host 唯一裁定：`TaskRecord.parentId` 的深度上限是配置项 `maxSubtaskDepth`（1..3，默认 1），创建、`set-parent` 关联与导入修复共用 `src/core/subtask.ts` 的存在性/环/深度判定，浏览器只据此启停控件。一次执行开几个会话与树深无关：单卡执行只开它自己一个会话，子任务由这个会话自行派发（见上节「父卡自治派发」）。权限门只看被运行的那张卡自身解析出的绑定：父卡不因子卡钉住未确认的高权限被拒，因为子卡根本不启动；子卡自行执行时，继承来的权限仍按祖先链解析，并连同提供它的祖先的人工确认戳一起过确认门，而权限绝不在创建时复制到子卡卡片上，workspace/模式/模型按用户看到的预填值存卡。配置项 `runLaunchWidth`（1..16，默认 3，volatile，范围与换算的唯一来源是 `src/core/launch-width.ts`）只决定多张卡同时要执行时，同一刻最多几个执行被准入创建会话，其余排队：队列在 run group 之间轮转、组内 FIFO，排队中的 execution 若已被结算则不再启动，Host 停止时仍在排队的执行记为 `cancelled`（退回调度次数，与中断恢复同义）；单卡执行只开一个会话，所以它不改变单卡的执行形态。已在运行的任务不进入新的 run group（cron 同样），且运行中的参与者不能被 `set-parent` 改挂或解除关联——它的链接可能仍是某个运行中 run group 的父指针。

- 新建卡片的执行目标默认值由看板设置卡的「新建卡片默认值」专题给出，四个键 `cardDefaultMode` / `cardDefaultPermission` / `cardDefaultModel` / `cardDefaultReasoningEffort` 都默认空 = 不设置，且都是 volatile：改动即时生效、只作用于之后新建的卡片，留空时创建行为与未配置一致。它们只是预填，不改变任何既有语义——取值优先级为「新建对话框的显式选择 > 复制卡片的源卡或新建子任务的父卡已钉住的值 > 看板默认值」，父卡权限永不参与（权限不在创建时复制到卡片上，见上一条）；思考档位默认值只在卡片最终钉住的模型就是 `cardDefaultModel` 时才生效，未配置默认模型时失效；高于会话权限基线的默认权限仍只是预填，执行前的人工确认门照旧。Host 创建路径按 opt-in 补齐：创建动作带 `applyCardDefaults: true` 时只填调用方没有给的值，目前由 `task_board_create` agent 工具设置；扩展提供方的 `tasks.create` 与旧数据导入不传该标志，行为不变。契约见[新建卡片默认值决策](../../.agents/notes/implemented/feature/2026-10-14-task-board-new-card-defaults.md)。

- 思考档位的模型绑定、清空与继承以[思考强度决策](../../.agents/notes/implemented/feature/2026-10-11-task-board-reasoning-effort.md)为准。

## 浏览器镜像与推送

- 会话目录读取（`src/core/working-directory.ts`）：优先全量投影 `workingDirectory`，其次摘要 `projectionValues.workingDirectory`，回退列表行 `cwd`（header.cwd）；`workingDirectoryHost` 非空时 `localDirectory` 仍用于本机工作区路径匹配（不把远端 `host.cwd` 当本机路径），`executionDirectory` 取 `host.cwd`。用户消息建卡的 workspace 推断在 `src/client/index.ts` 走该解析，不改变执行目录安全边界。

- SSE 只提示 `revision` / `scheduler` / `power`，不携带任务。镜像的重读入口只有五个：变更帧（revision 前进）、连接建立或重建（`EventSource.onopen`）、页面恢复可见、流报错（`EventSource.onerror`，按 `STREAM_ERROR_NOTIFY_MS` 节流）、以及镜像里仍有未结算执行时的一次有界校验读取（`src/client/pending-verify.ts`，`PENDING_VERIFICATION_MS` 15 秒）。无未结算执行的空闲看板一次都不读，符合「空闲看板不轮询」。
- 流必须能被判定为失效：`/api/task-board/events` 的写失败（Node 只在写回调里报告，返回值是背压而非错误）与响应 `error` 事件都立刻清心跳、注销订阅并 `destroy` 响应，浏览器因此看到连接关闭、`EventSource.onerror` 触发重读。心跳是 SSE 注释帧，浏览器不把它交给面板，所以它只负责在链路上保活，不是数据帧，也不得被当作数据帧使用。
- 为什么必须有校验读取：帧是唯一无法从浏览器验证的信号——连接可以保持打开却不再投递（半开套接字、停读的中转），此时既没有 `onerror` 也没有帧，镜像会一直显示「进行中」，而账本早已写入 sessionId 并结算。

## 卡片附件（issue #1979）

- 账本只存附件**元数据**（`src/core/attachment.ts` 的 `TaskAttachment`）：类型、存储标识、名称、字节数、媒体类型、精确字节的 sha256，以及图片的宽高。绝不写字节、base64、data URL 或上传时间。`TaskRecord.attachments?` 与 `NewTaskInput.attachments` 都是增量字段，旧卡片没有它们时行为完全不变；严格加载归一化逐条修复（丢弃不可用条目，应用数量 8 / 单件 10 MiB / 合计 32 MiB 上限），旧卡片默认为空。
- 附件**名称**只有一种形态：`canonicalAttachmentName` 的规范形（路径取叶子、控制字符与换行折成空格并折叠、去掉首尾空白、有界长度，空则用固定占位）。Host 上传时先规范化再发布，线上闸门只接受**已经是规范形**的名称，因此客户端与 Host 对同一个名字达成一致；图片校验还会比对存储自己的名称。名称进 Prompt，因此它必须是单行且不含任何路径部分。
- 图片元数据必须带**正的**宽高：缺失或非正的宽高在闸门被拒、在加载时被丢弃（绝不补成 0×0），`imageRefOf` 也拒绝无尺寸的记录。
- 同一存储标识在一张卡里只能出现一次：表单与核心按 attachmentId 去重（先出现者胜），线上闸门拒绝重复标识的列表，加载时同样去重；表单对同一份内容只暂存一行。
- 部署的**官方图片批次限额**（`imageLimits.maxImagesPerMessage`、`maxMessageImageBytes`、`maxImageBytes`）与看板的 8 / 10 MiB / 32 MiB 取更严者：快照公布这些值，表单按它们拒绝选择，Host 在**写入校验**与**执行解析**两处都拒绝超预算的卡片，因此超预算的图片集永远到不了 Prompt 入队。
- 附件元数据是客户端断言，Host 不相信它：写入账本前必须由 `host-service.ts` 的 `applyVerified` 读回官方附件存储核对（图片读回比对、文件流式重算摘要），无法证明的引用拒绝整个动作。进程内的能力面、agent 工具与旧版 import 都不接受附件，因此伪造的元数据无法进账本。
- 官方附件存储是**可选**服务（`ctx.get('attachments')`），看板不注入它：部署不提供时看板照常挂载，附件相关面一律回答类型化的「存储不可用」。附件限额随快照公布，部署自身的 imageLimits 更严格时下调公布值。
- 上传走 `POST /api/task-board/attachments/upload`：图片走 `validateImage` + `saveImage`（类型与解码由存储判定），文件走 `saveFileStream`（字节流式计量与摘要，内存不随文件大小增长）。两条路径都按**实际请求流**字节封顶，返回 Host 自己算出的元数据。超限的请求被拒，**不会进入账本**；SDK 不保证已写入后端的部分对象被清理，因此看板不承诺后端不留残余。图片读取走 `GET /api/task-board/attachments/image?id=`，且只服务**本看板某张卡片引用过**的标识。
- 执行时每次运行都重新解析附件：图片成为 Prompt 的图片部件（排在文字部件之后），非图片文件用 `ctx.attachments.fileHostPath(ref)` 的可读路径写进独立于交接引用的只读附件小节；路径缺失或不可读时运行在 Prompt 之前失败，绝不静默丢掉附件。
- 图片能力预检用**实际路由**（卡片钉住的模型，或复用会话当前所在路由）与 `ctx.llm.resolveModelInfo(provider, model)`：模型目录没有输入模态信息，不得用于回答该问题。声明了模态且不含 image 时在**Prompt 入队之前**拒绝（会话此时可能已经创建）；模态缺席（未知）时放行。路由**解析不出来**时预检被跳过，此时官方 Host 的检查仍是兜底。
- 官方存储没有删除接口：移除附件或删除卡片只移除元数据，界面与 README 都只承诺「移除」，不承诺物理删除，也不做任何删除绕路。附件在首次执行后冻结，归档卡片同样不可改附件；文本内容的跑后编辑边界见[执行快照决策](../../.agents/notes/implemented/feature/2026-11-22-task-board-execution-content-snapshots.md)。
- 编辑表单只在**结果集合与卡片当前集合不同**时才把附件放进 patch：只改标题或标签的编辑不重读、不重验附件，在没有附件存储的部署里也照常保存。表单提交期间移除按钮禁用，拖放区可聚焦且可用键盘操作（回车/空格打开文件选择器，按钮自身不被重复触发）。附件失败保留自己的类别：存储不可用在动作路径上同样是 503，而不是被压成 400。
- 契约全文见[卡片附件决策](../../.agents/notes/implemented/feature/2026-10-30-task-board-card-attachments.md)。

## 父卡自治派发

- 执行一张卡片只开它自己一个会话：父卡执行不为任何子任务创建 execution，子卡也不进入运行列，这次运行开出的 run group 恒为单成员。直接点某张子卡执行时它自己就是这次的 root，照旧单独开一个会话——即使它有父卡、自己也有子任务，也不展开。
- root 存在未完成后代时（任一后代不在「完成」列且未归档，口径唯一来源是 `src/core/subtask.ts` 的 `hasOutstandingDescendants` / `outstandingDescendants`），这次执行在启动时强制改用配置项 `parentDispatchPreset`（默认 `LIANGSHEN_PRESET_ID` 即 `liangshen`，梁神模式，预设来自 `packages/dsh-liangshen`；空白值回退默认，volatile 配置每次启动读取）：这是执行时的覆盖，绝不写进卡片的 `mode`。强制生效时跳过 session 复用、新开会话。部署没有注册该预设或预设不可用时 fail closed：卡片进失败列，原因写明配置的预设 id 与缺失或不可用详情；配置为 `liangshen` 且部署运行 legacy Agent Teams 那一代时同样 fail closed（指纹是 `LEGACY_AGENT_TEAMS_TOOL`，即 `spawn_teammate` 这个工具）：该预设的 R0.5 闸门会把会话判为不可编排、弹一次提问后停下等人回复，而定时 / 无人值守执行没有人可回复，因此启动在任何会话存在之前就被拒绝，卡片上写明 `LEGACY_AGENT_TEAMS_REASON`；换成其他可用预设时不套用这项仅针对 `liangshen` 的兼容性拒绝。探测读不到工具注册表时一律按「不是 legacy」处理，强制行为与从前一致。没有未完成后代的卡不受影响，执行形态与平常一致。
- 启动 Prompt 多一段派发指令：列出各未完成子卡的标题、任务 id 与状态，说明本次不为它们额外开会话，要求先用 `task_board_get` 读子卡，再用 `subagent` 按依赖顺序派发（互不依赖的可以并发），完工前用 `task_board_manage({action:'record-external-outcome'})` 一次性回填结论。
- 结论兜底：root 自身执行终结时，对本次运行仍未回填、且属于 root 未完成后代的卡片，Host 写一条 external 记录（`initiatedBy` 前缀 `parent-run:`，说明「本卡未单独开会话执行、结论继承自父卡运行」）。同一张卡已有本 run group 的 execution、仍有未结算执行、或已有更晚的终态记录时跳过，因此幂等；`cancelled` 的父判定不写。
- 为什么这样定：子任务之间有串行依赖，Host 侧并发开会话只能把依赖顺序变成运气；Agent Team 的 teammate 同样是一次性全派生，解决不了串行，还在看板上多压一层语义。因此该模式整体退役：协议的 create/patch 团队字段、快照里的团队可用性标志、agent 工具的团队运行参数、团队 provider 配置项与 Host 侧 `spawnTeammate` 调度面全部移除；`TaskRecord.teamRun` 只为读历史保留，不迁移、不写新值。
- 历史账本里已有的 team run group 仍要能收口：启动恢复与每次会话轮询先折叠已可裁决的运行——Lead 已记录自身结果时，Team 仍挂着的成员一并按 Lead 判定结算；成员全部结算的父子链一并终结。折叠幂等，已折叠的运行不再写入，因此旧运行不会挂死。

## Agent 工具面

- 八个模型可见工具 `task_board_list` / `task_board_get` / `task_board_create` / `task_board_update` / `task_board_set_parent` / `task_board_run` / `task_board_manage` / `task_board_schedule` 定义在 `src/host/agent-tools.ts`，经 `ctx.tools.register` 注册。它们只调用同一个 `TaskBoardHostService`（账本 action + 快照），不复制业务规则：fail closed 钉子、权限确认门、子任务深度门禁、运行中任务锁在工具面全部照旧生效。`task_board_manage` 的动作集合为 `move-backlog` / `move-todo` / `move-running` / `move-done` / `move-failed` / `archive` / `restore` / `delete` / `settle` / `record-external-outcome`（原 `reset-verification` 动作已随任务验收子系统移除）；其中 `settle` 把看板已无法观察的运行中卡片（含它辖下的成员 execution）强制结算为 cancelled，原因里记录调用者，卡片回到待办列，供人工/agent 解卡——移动、归档、删除都拒绝运行中的卡片，这是运行中卡片此前唯一的出口。
- 注册跟随 `enabled` 主开关（关闭时不注册）；工具注册表按可选服务解析而不写入 `inject`，因此运行时不提供注册表的部署仍会挂载看板，只失去工具面（与可选 `llm` 的容忍度一致）。
- 析构只释放、不重注册：cordis 在 fiber 运行 disposer 前先标记 UNLOADING，届时 `Fiber.effect` 拒绝任何新注册，所以 `setToolsEnabled(false)` 不碰扩展工具注册表（只有启用路径重绑），`syncTools` 也把 `INACTIVE_EFFECT` 视为「宿主正在退场」而不上报——其他拒绝仍按 error 记录。提供方的 `active` 是「看板 x 扩展」这道闸，不是宿主生命周期，两者不可互相推断。
- 刻意不提供 `confirm-permission`：高于权限基线的绑定只能由人工在界面确认。工具面同样不接受命令、可执行路径或 shell 文本。
- 工具描述是面向模型的英文文案（含中文触发词），不进 locales 字典；领域拒绝以 `ok:false` 值返回，便于模型自行纠正。

## 外部提供方扩展契约

- 看板声明四个子席位 `task-board.detail.section`（props `{ task, dispatch }`）、`task-board.settings.section`（props `{ dispatch }`）、`task-board.card.decoration`（props `{ task }`）、`task-board.compose.section`（props `{ contribute }`，新建弹窗「执行方式」区块内、会话复用开关之后渲染，仅在该区块展开且确有提供方时出现；提供方经 `contribute(extensionId, payload)` 上报写进新卡 `integrations` 的草稿，`undefined` 撤销，同一 id 后一次覆盖前一次，非法或超限的那一条丢弃并记一次警告、不影响建卡）；注册组件在 `register` 选项声明 `children` 并在组件内用 `renderSlot` 消费，经内部 React context 穿透到详情页、设置卡、卡片与新建对话框；跨包扩展只在自己包内同形 `declare module` 声明这些键，不得 value import 看板。看板不再出现提供方名字：`src/tool-surface.ts` 是 `scripts/sync-shared.mjs` 生成的副本，家族 tool-section 顺序表只登记宿主插件的 order，外部扩展用家族自己的 `EXTENSION_TOOL_SECTION_ORDER` 槽位排在宿主之后，因此副本里没有提供方 id；`grep -rn github packages/dsh-task-board/src` 为 0。
- host 与 client 各发布一份 cordis 服务 `taskBoard`，API 版本常量为 `TASK_BOARD_API_VERSION = 1`；provider 按该常量协商，版本不匹配即可见拒绝，且不影响看板继续服务。
- provider 只见宿主能力面 `tasks.{ list, get, create, patchContent, setStatus, linked }`、`integration.{ read, write }`、`events.{ onStatusChanged, onExecutionSettled, onTaskDeleted }`、`publish`、`registerTool`，另有可选的增量成员 `tasks.rework(taskId, instructions, initiator)`、`sessions?.followUp(taskId, text)` 与 `launch?.intercept(handler)`（apiVersion 仍为 1，成员缺席即该部署不提供，provider 探测后再用），以及客户端能力面 `dispatch` / `registerVisibility` / `registerGrouping?` / `subscribe` / `snapshot`；`HostTaskLedger` 不进服务面。`followUp` 把一条后续用户消息投递到卡片当前执行所在的会话，没有执行在跑时投到最近一次的会话；`rework` 在同一个会话里重跑一张已执行过的卡，返工指令记在执行记录上，运行锁、权限确认与花费上限照旧生效，且绝不改写已冻结的卡片内容；卡片不存在、从未执行过、正在运行、已归档、会话不可达都以看板自己的拒绝返回。`launch.intercept(handler)` 是启动接管：看板在唯一一处闸口询问已注册的 handler（有会话与执行记录之前，手动/重跑/定时/工具四种触发都经过，返工按 manual 到达），`undefined` 照旧启动、`{ kind: 'local', promptPreamble }` 仍由看板自己的会话执行并把前言沿标签前缀那条路径注入、`{ kind: 'external' }` 不建会话也不写执行记录（只进运行列，随后由提供方用 `record-external-outcome` 收口），handler 抛错按未拦截处理并记录，扩展停用或注销后不再被询问。`tasks.create(draft, { payload, hidden })` 的 draft 是 `title` / `description` / `prompt` 加可选的 `status` / `parentId` / `workspaceId` / `mode` / `model` / `reasoningEffort`：三个执行目标原样交给看板建卡逻辑裁决（调用方给的优先、父卡钉子补齐、扩展建卡不套用看板新建默认值），未知 preset 或模型不在建卡时判死而在运行时 fail closed；draft 不含 `permission`，这样建的卡照旧要过人工确认门。
- 客户端来源分组是 API v1 的可选增量：provider 注册 `(task) => { id, label } | undefined`，注册顺序中第一个认领者生效，controller attach 前的 pending 注册与挂接后的 disposer 都保持有效；函数只存在浏览器内存，五列与归档只消费通用组 id/label，不解释 provider payload。
- 载荷不透明：`TaskRecord.integrations` 是 `Record<string, unknown>`，只校验纯 JSON 对象且单条不超过 64KiB；协议只有泛化的 `{ kind: "extension-action", extensionId, action, taskId?, payload? }`；快照只有 `extensions?: Record<string, unknown>`；不做账本 schema 迁移，远端语义的归一化不再被看板核心引用。
- 凭据不出网：出站投影的唯一实现在 `src/core/wire-projection.ts`，入口是 `TaskBoardHostService.snapshot()` 与 `apply()`（HTTP `state`/`action` 应答与远端桥 `board.snapshot` 都从这两个出口走）。投影把每条扩展载荷里按整键、大小写不敏感、任意深度命中的 `leaseToken` / `lease_token` / `token` / `secret` / `password` / `apiKey` / `credential` 剥掉；账本保留原值，提供方只能经进程内 `integration.read` 或主机侧直接读账本取回。新增提供方需要凭据时必须主机侧读账本，不得写进 `integrations` 后指望客户端读回。
- 不变量由看板上收执行：`patchContent` 复用 `canEditTaskContent`（未归档且无未结算执行才可改内容）、`setStatus` 走既有列与权限门禁、事件回调 try/catch 隔离且绝不打断执行；远端身份的索引归 provider，看板不提供 `findTaskByGitHubIdentity` 或 `updateTaskIntegrations`。
- 开关三态：loader 行禁用（需重启，最重）> 扩展 `enabled`（volatile，默认 true，即时惰性：停轮询、停写回、注销工具、撤下详情区与徽章，不清数据）> 看板总开关；扩展的设置区块必须保持可达（它是重新开启的地方），只收放其中的配置表单。契约全文见 [Agent Note](../../.agents/notes/implemented/architecture/2026-09-30-task-board-extension-contract.md)。

## 电源保护

- `preventIdleSleep` 默认 `false`。开启后，全部 DSH running session、任一已启用 cron 或未知 session 状态都构成持锁理由；仅在已确认无运行会话且无计划时释放。
- macOS 只允许 `/usr/bin/caffeinate -i -w <pid>`；Windows 只允许从 `SystemRoot` 解析的 Windows PowerShell 固定 helper 和 `ES_CONTINUOUS | ES_SYSTEM_REQUIRED`。Linux 只允许绝对路径 `systemd-inhibit` 的 `idle`/`block` lock，不得请求 `sleep`、显示器或 lid-switch inhibitor。
- helper 必须 `shell: false`、固定参数、不依赖 PATH、失败有界退避，并在设置关闭、插件卸载和 Host 退出时清理；不得修改电源计划或要求管理员权限。无 systemd-logind 的 Linux 和其他平台只报 `unsupported` 或可见错误。

## 文件归属与测试

- Host 协议、账本、runner、scheduler 编排和 power 状态机放 `src/`；浏览器 transport 与 UI 放 `src/client/`；纯 cron、任务转换与子任务层级规则（`src/core/subtask.ts`）留 `src/core/`。
- Host 功能只依赖官方 `@deepseek-ai/*` NPM SDK，不得导入 DSH 源码。`src/dsh-home.ts` 与 `src/loopback.ts` 是 `shared/host/` 经 `scripts/sync-shared.mjs` 生成的副本，禁止手改。
- 变更账本、协议、runner、cron 或 power 时补对应单测；原生 helper 只在 `DSH_POWER_SMOKE=1` 且平台为 Windows/macOS/Linux 时运行 smoke，Linux 无可用 logind system bus 时显式跳过原生部分。

## 提交前检查

```sh
pnpm --filter @linxin666/dsh-client-ui-task-board typecheck
pnpm --filter @linxin666/dsh-client-ui-task-board test
pnpm --filter @linxin666/dsh-client-ui-task-board build
pnpm docs:check
```
