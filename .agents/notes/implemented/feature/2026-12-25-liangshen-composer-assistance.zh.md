# Agent Note: 梁神输入框预测与 Prompt 增强

Status: implemented

## Problem

梁神工作流改动只影响规划与派发，没有给输入框增加能力。回复结束后用户仍看不到下一条指令建议，已有 Prompt 也没有安全的增强入口。补齐的能力不能自动发送预测、覆盖较新的输入、把模型凭据暴露给浏览器，或改变其他预设组合的会话。

## Decision

输入框辅助与其设置都归 `dsh-liangshen` 包。`promptPrediction` 与 `promptEnhancement` 默认 `false`；`predictionCandidates` 默认 `3`、取 1 到 3 的整数（设置卡为 1/2/3 分段控件）；`predictionModel` 是默认 `''` 的 volatile 字符串。预测只注册在官方 `conversation.chat.turnTail` 槽位上，只在最新一条合格已完成回复下渲染紧凑菜单，不在历史回合堆叠。回合尾部放置、显式激活直发、键盘目标范围与完整签名刷新细则由 [梁神预测移入回合尾部并改为显式确认直发](2026-12-25-liangshen-prediction-turn-actions.zh.md) 所有。

预测的合格回复要求回合状态 closed、`turn.end` 的 `data.reason.kind === 'completed'`，且官方 `turn-tail` 数据的 `closing` 非空并带非空助手正文。以 `aborted`、`error`、`blocked`、`interrupted` 或 `max-tokens` 结束的回合以及 completed 但无助手正文的回合，都不请求、不渲染候选，也不推进锚点或顶掉上一条合格回复的建议。Host 也在有界最近事件窗口内要求最后一个 `turn/end` 的 reason 为 `completed`，并要求有界上下文在最后一个用户消息之后含非空助手回复正文。

`predictionModel` 为空时预测跟随当前会话模型：Host 先读实时 Agent 的 `model.current()`，再读会话 `modelSelection` 投影的 `next`（回退 `lastUsed`），最后才回退 `requestHeader`；客户端读取 `modelSelection.next`（或会话 `projectionValues` 回退）以感知 `model/selection` 变化。跟随模式下切换当前会话模型会改变请求签名，中止旧在途请求、收起旧候选，并为当前回合请求一次。`predictionModel` 非空时（按首个 `/` 拆 `provider/model`，模型 id 可含更多 `/`，最大长度由 120 + 1 + 200 = 321 派生）只把预测路由到该 provider/model，覆盖值非法或调用失败绝不回退会话模型；增强路由由 `enhancementModel` 独立所有。每次预测只发起一次有界模型调用：`PREDICTION_MAX_OUTPUT_TOKENS` 为 4096，Host 的 `PREDICTION_TIMEOUT_MS` 为 60 秒，浏览器的 `PREDICTION_CLIENT_TIMEOUT_MS` 为 66 秒（高于 Host 截止时间以让 Host 超时先结算）。这些预算为推理模型在推理 token 之后输出可见正文预留时间与输出 token 空间——非推理模型仍在流完成时立即返回——并不保证每个模型都产出候选。插件绝不修改 `reasoningEffort`，绝不按任何 provider 特判，绝不自动重试或重复模型调用；无可用正文的 `max-tokens`、超时与中止仍返回空候选。

两项能力都在 Host（`header.agentPreset`）与客户端（`useProjection('agentPreset')` 带回退且失败关闭）拒绝非梁神预设，预测还检查权限与 running/plain/空草稿状态，并只使用公开 slot 与 `InputActions` 契约，不接触私有 Lexical 或消息 DOM。候选生成本身绝不自动发送；显式点击或 `Alt+Enter` 重新核对会话、预设、运行/权限、空 plain 草稿、实时 `draftRev`、owner `turn`/`seq` 与签名/代次，然后执行一次 CAS `insertText` 后紧接同步 `submit()` 并立即收起。

增强是对非空、无引用 occurrence 的纯文本草稿执行的显式操作，`enhancementModel` 为空时使用当前会话模型路由（`getRoute` 优先读实时 Agent `model.current()` 再回退 `requestHeader`，绝不使用 `predictionModel`），绝不自动发送。增强按钮带短文案、非 emoji 图标、可访问名称与清晰加载态。视口宽度至少 640px 时预览将原文与增强文并列为双栏，低于 640px 单栏排列；限高文本框内可滚动，取消与应用按钮位于滚动区外。应用前核对会话、预设、文字、修订号与 phase 后才调用 `inputActions.setDraft`；过期响应不能覆盖后续编辑。

两个设置下拉框的模型选项都来自 `GET /liangshen/prediction/models`，这是一条要求鉴权、只读的 Host 路由，调用 `listProviders()` 与 `listModels(provider)` 并带单 provider 超时上限（`PREDICTION_MODEL_CATALOG_TIMEOUT_MS`，默认 10 秒）。它只返回有界、去重、派生长度上限 321 的 `{ provider, model, label }` 条目，绝不暴露凭据或端点。部分 provider 失败或超时返回存活模型并置 `partial: true`；全部失败或超时返回受控 `internal_error` 且不暴露细节。浏览器 store 对 GET 应用自身超时（`PREDICTION_MODEL_CATALOG_CLIENT_TIMEOUT_MS`，默认 13 秒）并清理 abort/dispose 定时器，在加载与错误间保留上一份 ready 选项。原生 `<select>` 只在 `ready` 目录缺少已存值时标注不可用。用户文案归包内 zh/en 字典与集中的 `dsh-i18n` ru 镜像。

`predictionTiming` 是默认 `turn` 的 volatile `turn | agents | agentsJobs | manual` 选择，旧 profile 保持每轮后生成。`agents` 读取官方浏览器 `sessions.list` 快照中 `byId` 的 `origin === 'subagent'` `parentId`/`running`（排除普通 fork），带环保护遍历所有后代层级、忽略无关会话，并订阅列表，在最后个后代落定时重估同一锚点，不轮询也不新增 Host 路由；列表不可用时安全等待。`agentsJobs`（标签「Agent 与后台全完成」/ `Agents & jobs`）把同一子 Agent 树门控与本会话拥有的后台任务门控叠加。后台任务门控由 `RemotePredictionJobRoster` 基于官方 Gateway `remote.$stream` + `remote:job.list`（`job/list`）端点实现，经 `ctx.inject(['remote:job'])` 软接入（不硬注入，缺少 job 命名空间不会阻塞梁神拨杆或设置卡挂载）：流按被 watch 会话做引用计数共享，只为锚点已就绪的 `agentsJobs` 轨道打开，在切换模式、最后一个观察者 detach、roster 卸载或控制器销毁时释放。只有 `owner === sessionId`、`attached !== true` 且状态不是 `completed`/`killed`/`failed` 的任务才阻塞（无主、他方会话与附带前台任务忽略；未知的非终态状态按未结束安全等待）。由于空列表在 `ClientJobsModel` 中没有 key，`RemotePredictionJobRoster` 自行记录每个条目的就绪位：初始未就绪，只有收到当前物理代里有效的 `type === 'rows'` 帧（含 `jobs: []`）才就绪，每次物理代 `open` 与 `carrierFailed` 时重新标为未就绪，流失败或退出时同样关闭就绪位。`remote:job` 不可用或流正在重连时不发 POST、保持等待；精确匹配当前签名的已存候选仍按共享签名恢复规则恢复。`manual` 发布最新回合操作而不自动请求（刷新重载时先零 POST 恢复匹配的已存可见候选），只有显式 `request(sessionId)` 才清同签名 tombstone 并启动一次带进度状态的请求；收起手动候选后恢复操作而不重新生成。时机进入 `configKey` 与 `anchorSignature`。非空 `enhancementModel` 使用解析出的精确 provider/model，绝不读取 `predictionModel`，失败不改投；设置变化时客户端立即中止旧请求并清掉过期预览，Host 也独立丢弃迟到的在途旧结果。菜单状态只保留为键盘守卫，不再禁用增强点击或应用；不可增强状态显示不同的本地化提示原因。

部分取代说明（2026-12-27）：在非手动自动时机下，本 note 中「绝不自动重试或重复模型调用」与「未变化的失败或空结果不会自动重试」条款（以及 Testing、Consequences 里对应的同签名失败/空结果不重试表述）由 [LiangShen 预测冷启动重试与一键重试提示](2026-12-27-prediction-cold-start-retry.zh.md) 取代，新增有界退避单次自动重试与一键重试提示。单次 Host 预算、本地中止绝不自动重试与 `manual` 只点击调模型契约保持不变。

## Testing

自动化测试覆盖 Host 上 `model.current()` / `modelSelection.next` / `requestHeader` 优先级、`installPredictionHost` 实时 `model.current()` 跟踪、客户端 `modelSelection.next` 切换下的跟随模式取消与重新生成、非空 `predictionModel` 覆盖优先与失败不改投，以及增强不受 `predictionModel` 影响。全部非 completed 的 `turn/end` reason（`aborted`、`error`、`blocked`、`interrupted`、`max-tokens`）、缺失 reason、`closing: null`、无正文 closing blocks 与最后用户消息后无助手正文均在 Host 与客户端渲染/observe 双侧测试，并验证不顶掉上一条合格回复建议。请求签名测试覆盖候选数 1 到 3 再回 3、`predictionModel` A 到 B 再回 A、跟随与覆盖下会话模型变化、`promptPrediction` off/on 的正向变化与同签名负向重复，以及失败/空结果同签名不循环、改签名后重试成功。键盘目标矩阵用真实 DOM 事件与 window capture 测试 `input`、`textarea`、`select`、`button`、`a`、非输入框 contenteditable、菜单、模态对话框、popover、body 与输入框编辑器，并覆盖输入法守卫与普通候选点击。模型路由长度测试从 field parse、设置卡提交到 Host `prepareCall` 验证派生 320/321 边界与单段上限。目录超时与中止测试覆盖单 provider 部分超时、全部超时 500、调用方 abort、控制器 `dispose()` 与 socket close 后定时器数为 0；客户端测试覆盖忽略 abort 的永久挂起 fetch、加载/错误保留上一份 ready 选项且不标不可用以及重试恢复。增强测试覆盖预览、应用守卫、过期修订/草稿、加载取消、响应式 CSS 与滚动。预算测试固定 `prepareCall` 的 `PREDICTION_MAX_OUTPUT_TOKENS` 为 4096，固定 Host `PREDICTION_TIMEOUT_MS` 为 60 秒（59 秒时未中止、60 秒时中止并返回空且 `prepareCall` 恰好一次、无 `reasoningEffort` 注入）和客户端 `PREDICTION_CLIENT_TIMEOUT_MS` 为 66 秒（65 秒时未中止、66 秒时中止且超时后零自动重试、定时器残留为 0，快速响应立即返回且定时器清理）。包内 vitest、typecheck、build 通过，全仓 test-standards、i18n、文档、emoji、lint 与运行时依赖检查通过；真实 GUI 验收证据记录在[回合尾部预测与显式直发决策](2026-12-25-liangshen-prediction-turn-actions.zh.md)。

## Superseded placement and adoption

以下五段逐字保留 2026-12-25 原始 `Decision` 文本作为历史记录。凡与上方 `Decision` 或所链接回合尾部记录冲突之处，均以现行 `Decision` 为准。

能力与其设置都归现有 `dsh-liangshen` 包。`autoPlanEntry` 与 `planApprovalGate` 默认 `true`，`promptPrediction` 与 `promptEnhancement` 默认 `false`，`predictionCandidates` 默认 `3`、接受 1 到 3 的整数。Host 通过 `liangshenWorkflow.get()` 暴露实时解析后的 volatile 设置。本地 auto-router 只在梁神场景读取 `autoPlanEntry`，`planApprovalGate` 经预设重声明写入现有 dispatch guard；关闭后者仍保留子代理调用主控工具的限制与运行中子代理纯等待守卫。

预测只在 running 到 settled 的迁移、草稿为空且处于 plain 可编辑状态时启动。客户端按回合去重、记录 `draftRev`，状态变化时 abort，并拒绝过期响应。采用候选通过公开且带修订号防护的 `inputActions.insertText`，绝不调用 submit。鼠标、`Alt+Up` / `Alt+Down`、`Alt+Enter` 与 `Esc` 共用同一控制器；IME 组合输入与打开的菜单不被截获。

增强是对非空、无引用 occurrence 的纯文本草稿执行的显式操作。Host 返回保留原意、语言、约束与标识符的完整改写。客户端并排展示原文和增强文，期间不修改草稿。应用时再次核对会话、预设、文字、修订号与 phase，再调用公开 `inputActions.setDraft`，绝不提交。编辑后才返回的结果已过期，不能替换新草稿。

两条 Host 路由都要求 Web 鉴权，并用会话现有 provider/model 调用 `ctx.llm.prepareCall`。Host 拒绝 durable `header.agentPreset` 不是 `liangshen` 的会话，客户端独立检查官方 `useProjection('agentPreset')`，以 `projectionValues.agentPreset` 为回退，识别失败即关闭。增强优先读取实时 Agent 的 `model.current()`，再回退到 `requestHeader`，因此空白会话在首个请求前也能增强。预测还要求有界最近事件窗口内存在已结束回合。请求体、上下文、输出、候选数、并发与超时均有上限；浏览器拿不到 provider 凭据，也没有独立模型端点。

用户文案归包内 zh/en 字典与 `dsh-i18n` 的集中 ru 镜像。输入框控件只使用官方 slot 与 InputActions 契约，不读取或改写私有 Lexical 状态。

## Alternatives considered

新建独立工作流插件被否决，因为它会把同一预设的设置和生命周期拆到多个包，并重复梁神已有集成接缝。能力留在 `dsh-liangshen`，复用官方 Host LLM、WebRoute、slot 与 InputActions 服务。

在助手仍运行时生成建议，或持续补全半句草稿的方案被否决。运行中预览会与回答竞争并打扰当前回合，片段补全也会让采用与过期判断含混。建议始终是完整的后续指令，而不是片段补全。

预测一生成就自动发送，或增强一返回就替换草稿被否决。两条路径都要求用户显式操作，增强在应用时还必须再次确认文字与修订号未变。

为简化替换而读取私有 Lexical 编辑器，或用私有编辑器状态驱动发送被否决。私有节点与内部状态会耦合到壳层内部实现，并可能丢失 chip 或 quote。公开 slot 属主值与公开 InputActions 是唯一编辑器边界。

轮询 Host Agent registry 或新增后代状态 endpoint 被否决。官方浏览器会话列表快照已经提供带订阅清理的血缘与运行状态，事件驱动重估避免第二事实源、轮询开销与新的鉴权面。预测与增强共用 `predictionModel` 也被否决，因为两种操作的费用、时延与质量要求独立。把打开或隐藏菜单视为草稿不可增强同样被否决：菜单守卫属于键盘处理，不属于鼠标资格。

直接读取 `ctx.jobs.state.getSnapshot().rows[sessionId]` 并配合 `ctx.jobs.watchRows(sessionId)` 作为后台任务门控被否决。官方 `ClientJobsModel.rowsReplaced` 在列表变空时删除会话 key，且在原本不存在的 key 收到首帧空列表时不发出变更通知，导致 key 缺失同时混合了「加载中」「明确空列表」与「流断开被清除」三种状态。`RemotePredictionJobRoster` 改为在 Gateway 可重连流上消费整集 `job/list` 帧，显式记录每个条目的当代就绪位并精确观测空数组，不轮询也不新增 Host 端点就实现确定性的失败关闭语义。

## Consequences

预测与增强只在对应 opt-in 功能被使用时产生模型费用，预测被显式激活后还会产生正常消息回合费用。跟随或覆盖模式下修改模型或辅助设置会按新签名针对当前合格回复重新预测一次，而未变化的失败或空结果不会自动重试。临时目录错误保留上一份模型选项，不会误标已保存模型不可用。WebServer、session、预设或 LLM 服务缺失时能力关闭，不回退到浏览器凭据。`planApprovalGate` 改动作用于之后组合的会话；辅助开关、`predictionModel` 与 `predictionCandidates` 实时读取。其他预设保持原有行为。原输入框 dock 放置与只填草稿采用保留在 `Superseded placement and adoption` 历史中，现行放置与发送行为归 [梁神预测移入回合尾部并改为显式确认直发](2026-12-25-liangshen-prediction-turn-actions.zh.md) 所有。
