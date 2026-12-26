# Agent Note: 梁神预测移入回合尾部并改为显式确认直发

Status: implemented

## Problem

下一条指令建议原先出现在输入框 dock，采用时只填入草稿。把建议放在输入框底部会让它与触发建议的那条回复脱节，而填进草稿后还要再手动发送一次，又让回合尾部菜单显得步骤割裂。移到回复尾部时，不能在历史回合堆叠菜单，不能在中断或空回复后显示，不能读取过期的请求头模型，不能读取私有 Lexical 或消息 DOM，不能让生成文本自动发送，不能让侧边栏输入框触发窗口快捷键，也不能在失败后循环请求。

## Decision

本记录部分取代 [梁神输入框预测与 Prompt 增强](2026-12-25-liangshen-composer-assistance.zh.md) 的 `Superseded placement and adoption` 小节中原样保存的输入框 dock 放置与只填草稿采用方式；其预设边界、权限守卫、输入法/菜单/弹窗守卫，以及响应返回时禁止自动发送的约束继续生效。预测注册在 `conversation.chat.turnTail`（`scope: 'session'`，owner 为含 `turn: TurnLocation` 与 `seq: number` 的 `TurnTailOwnerProps`），绝不注册到 `conversation.input.dock`。owner `seq` 是 Chat 提供的序列（`closing?.finalNode.seq ?? data.seq`），不同于 `turn/end` 事件序列；激活时将 owner `(turn.turn, seq)` 与快照 `(turn, seq)` 核对。

尾部满足 `isCompletedReplyTail` 才是合格回复：`turn.status === 'closed'`，`turn.end.data.reason.kind === 'completed'`，且 `turn.data.get('turn-tail')` 的 `closing` 非空并带非空助手文本块（`hasClosingAssistantText`）。组件渲染与 `observe` 都强制执行这一条件。只有合格尾部才推进会话 track 的 `latestTurn` 与 `latestTurnSeq` 锚点。以 `aborted`、`error`、`blocked`、`interrupted` 或 `max-tokens` 结束的尾部或 completed 但无助手正文的尾部既不请求也不渲染，也不推进锚点、不中止锚点工作、不隐藏锚点候选，因此绝不会顶掉上一条真实回复的建议。Host `predict` 独立要求 `hasSettledTurn`（最后 `turn/start` 之后的 `turn/end` reason 为 `completed`）与 `hasAssistantReplyText`（有界上下文中最后一条用户消息之后含非空助手文本）。

跟随会话模式（`predictionModel === ''`）使用当前会话模型而非仅用过期 `requestHeader`：Host `predict` 先取 `deps.getRoute`（`installPredictionHost` 默认 `getRoute` 读 `agents.get(id).model.current()`），再取会话 `projectionValues.modelSelection` 的 `next` / `lastUsed`，最后才回退 `requestHeader`。客户端从 `useProjection('modelSelection')` 取 `next`（回退 `lastUsed` 再回退会话 `projectionValues`）作为 `facts.sessionModel`，让 `model/selection` 投影更新到达 `observe` 并触发重渲染。非空 `predictionModel` 只覆盖预测路由（`parsePredictionModelRoute`，最大长度 `PREDICTION_MODEL_PROVIDER_MAX_CHARS + 1 + PREDICTION_MODEL_ID_MAX_CHARS` = 321），非法或失败覆盖直接失败关闭；增强绝不读取 `predictionModel`。每次 `predict` 只发起一次有界 `llm.prepareCall`：`maxTokens: PREDICTION_MAX_OUTPUT_TOKENS` 为 4096，Host 流截止时间 `PREDICTION_TIMEOUT_MS` 为 60 秒，客户端 fetch 超时 `PREDICTION_CLIENT_TIMEOUT_MS` 为 66 秒（大于 60 秒 Host 截止时间）。预算存在的理由是推理模型会先消耗输出 token 进行推理再输出可见 JSON 正文，需要为正文预留空间；非推理模型在 `finish` kind 为 `stop` 时立即返回，而更大预算并不保证必有候选（非 `stop` 完成类型、超时与中止仍产出 `[]`）。Host 与客户端都不改动 `reasoningEffort`，不按 provider id 分支，也不自行重试或重复模型调用；一个请求签名最多对应一个在途模型请求。

客户端用一个完整锚点签名 `[promptPrediction, predictionCandidates, effectiveRoute, latestTurn, latestTurnSeq]` 去重与刷新，其中 `effectiveRoute` 是非空 `predictionModel` 或已跟踪 `sessionModel`（`track.sessionModel` 只在 `facts.sessionModel` 非 undefined 时更新）。每个会话 track 各存一个 `lastRequestedSignature`（请求启动时写入）和一个 `dismissedSignature`（收起或完成发送时写入）。`evaluateTrack` 在在途请求签名与当前签名不同或草稿不可输入时中止在途请求并推进代次，在可见快照签名或 `draftRev` 不符时将其隐藏。一个签名最多启动一次新请求（受 `lastRequestedSignature` 与 `dismissedSignature` 约束），启动即写入 `lastRequestedSignature`，若响应到达时实时锚点签名已不匹配则丢弃。失败或空候选列表保持 `lastRequestedSignature` 不变，因此重复渲染或重复 `refreshConfig()` 绝不循环；之后的任何签名变化或 off/on 切换都会重试一次并成功。`refreshConfig()`（由 `subscribeConfig` 或设置表单订阅驱动）对所有 track 运行 `evaluateTrack`，即使输入 hook 没有事件，`predictionModel` 与 `predictionCandidates` 修改也立即生效。

点击候选或按 `Alt+Enter` 触发显式激活调用 `adopt`，重新核对梁神预设、非 running/removed/blank/awaitingFirstTurn、`canPrompt` 与子代理模式、`draft === ''` 且 `phase === 'plain'`、快照/`track.latest`/实时 `captureInsertion().draftRev` 三处 `draftRev` 一致、期望 `(turn, seq)` 等于快照及锚点 `(turn, seq)`、`dismissedSignature !== current.signature`、`current.signature !== ''` 且等于实时锚点签名、`snapshot.generation === track.generation` 且 `submit` 可调用。任一检查失败即不执行，不插入也不提交。全部通过时持有同步 `sending` 锁，用新捕获的 span 调用 `inputActions.insertText(text, span)`，仅返回 `true` 时设置 `dismissedSignature`、推进 `track.generation`、发布收起快照并同步调用 `inputActions.submit()`。绝不调用 `setDraft`，绝不接触私有 Lexical 或消息 DOM，`insertText` 拒绝时绝不提交。`Alt+Up`/`Alt+Down` 切换高亮，`Esc` 与图标关闭按钮收起，普通 `Enter` 绝不消费。

窗口捕获快捷键由 `isPredictionShortcutTargetAllowed(event.target)` 按目标限制，同时检查事件目标元素树与 `document.activeElement`，两者都必须通过：body/`HTML`/非元素目标只有在 activeElement 也通过时才允许；而 `input`、`textarea`、`select`、`button`、`a`、`option`、`dialog` 标签、`[data-composer-input]` 之外的 contenteditable、`menu`/`menuitem`/`listbox`/`option`/`dialog`/`alertdialog`/`combobox` 角色、`aria-modal="true"`、`popover`、`data-menu-popup` 一律拒绝。官方输入框编辑器根节点带 `data-composer-input`（`contenteditable`、`role="textbox"`），因此输入框子树通过。被拒绝时 `handleKey` 在任何 `preventDefault`、`stopPropagation`、改选中态或 `adopt` 之前返回 `false`。原有 `defaultKeyGuards()`（菜单、模态框、打开的 popover）与输入法 `isComposing`/`keyCode 229`/`Process` 守卫同样生效。候选按钮鼠标点击直接调用 `adopt`，不受键盘目标守卫影响。

## Testing

自动化测试验证 owner `seq` 快照/点击匹配与跨尾部旧引用不执行、`turnTail` 单独注册、全部非 completed reason 加缺失 reason 加 `closing: null` 加无正文 closing 在控制器 `observe` 与组件挂载双侧既不请求也不渲染且保留上一条合格回复建议，以及 Host 对五种非 completed reason 与无正文上下文的拒绝。实时模型测试覆盖 Host `getRoute`/`model.current()` > `modelSelection.next` > `lastUsed` > `requestHeader` 优先级、`installPredictionHost` 默认 `agents` `model.current()` 跨两个模型值跟踪且不依赖 `requestHeader`、客户端 `modelSelection.next` 切换组件重渲染取回新建议、跟随模式 A 到 B 在途中止与可见收起再生成，以及覆盖屏蔽会话模型变化与 off/on 切换的签名正反向矩阵。键盘测试从 `input`、`textarea`、`select`、`button`、`a`、非输入框 `contenteditable`、`role=menu`/`menuitem`、`aria-modal` 对话框按钮、`popover` 子节点、body 与 `data-composer-input` 输入框根/内层 span 派发真实 `keydown`，并测试输入框聚焦时派发到 window 的事件和输入框内输入法组合 Alt+Enter，断言被拒场景零 preventDefault/零 submit，放行场景恰好发送一次；候选点击发送单独断言。模型长度测试覆盖派生 321 常量、320/321 通过、121 provider 与 201 model 拒绝、field `parse` 与设置卡到 Host `prepareCall` 全链路提交 321 路由及未写入的 322 尝试。目录超时/中止测试用假定时器证明部分超时 `partial: true`、全部超时 500 `internal_error`、调用方 abort、控制器 `dispose()` 与 socket close 结束时 `vi.getTimerCount() === 0`，客户端测试证明忽略 abort 的 fetch 也在超时进入 `error` 并保留上一份 ready 选项、定时器归零与重试恢复；设置测试证明不可用后缀只在 `ready` 缺失出现且加载/错误间选项不跳动。包内 vitest、typecheck、build 通过，全仓 test-standards、i18n、文档、emoji、lint 与运行时依赖检查通过。预算测试固定字面值 `4096`（`prepareCall` 的 `maxTokens`）、`60_000`（Host 流在 59 秒存活、60 秒中止且 `prepareCall` 一次、无 `reasoningEffort`、`[]` 结果，随后快速后续请求立即返回且 `vi.getTimerCount() === 0`）和 `66_000`（客户端 fetch 在 65 秒存活、66 秒中止且总共只有 1 次 fetch、同签名零自动重试）。最终构建在隔离的真实 DSH Web GUI 中验证：`magpie/kimi/k3.1-pro` 在 4096 预算下用 17.9 秒返回一条两行候选。该路由后续一次空响应不显示菜单也不自动重试；切换到 `magpie/ollama-cloud/deepseek-v4.1-flash:1214` 后，同一回复在 2.0 秒内重新生成一条候选。鼠标与 Alt+Enter 激活均只产生一条用户消息，侧边栏输入框焦点抑制快捷键，模型与候选数设置持久化，增强只替换草稿，390px 下回合尾部候选与增强布局均无横向溢出。验证结束后已清理探测 Host、浏览器标签页和临时 home。 持久化与视觉更新测试另外在共享同一 `StorageLike` 的两个控制器之间重建实例，验证原候选与签名零 POST 恢复且使用当前实时 `draftRev`、非空草稿下保留隐藏并在清空后恢复、持久化 dismiss 与 consumed tombstone 阻止复活与重取、失败 `insertText` 不写 consumed、初次配置刷新无变化不清存储而实际改候选数/模型/开关会重取、跟随模式用 `effectiveRoute` 在投影到达前避免空路由 POST 且真实模型不同时只重取一次、新回合隔离、损坏/超额/抛错存储安全降级，以及 64 会话 LRU 淘汰与磁盘超额裁剪；存储 helper 测试覆盖严格字段/版本/长度上限校验与 key/sessionId 匹配。更新后的组件与 CSS 测试断言无外框标题行（图标加本地化标题与纯图标关闭按钮）、无数字编号/常驻 `kbd`/蓝色竖线、尾部箭头图标、`tabIndex` 为 0 与 focus-visible CSS、`aria-keyshortcuts`、原生 Enter 点击路径单次发送、菜单内 Escape 收起、两行截断以及 44px/390px 规则。本记录的 `Decision` 放置与直发决策保持不变。

## Alternatives considered

移到 `conversation.chat.turnTail` 后仍保留只填草稿不发送被否决。回合尾部位于已完成回复下方而非输入框内部，填入后还要再手动发送一次会增加一次上下文切换；显式点击或 `Alt+Enter` 完成一次经确认的动作，而候选生成本身依然绝不发送。

先调用 `setDraft(text)` 再调用 `submit()`（无论立即调用还是放在定时器或微任务里）被否决，改用 `insertText(text, span)` 加同步 `submit()`。`setDraft` 不返回是否受理也不做修订号防护；官方 `InputActions.insertText` 会检查实时编辑器修订号与 phase，在离散编辑器更新同步刷新提交投影后同步返回是否受理，并在草稿已变化时阻止 `submit()` 执行。

通过私有 Lexical 编辑器实例、查询消息 DOM 或派发合成 Enter 键盘事件来驱动发送被否决。这三者都会绕过公开契约或耦合到私有编辑器与壳层内部实现；`InputActions.insertText` 与 `InputActions.submit` 才是官方会话作用域边界。

跟随模式只从 `requestHeader` 读取预测模型被否决，因为切换模型后它仍指向上一回合的请求头，而实时 `model.current()` 与 `modelSelection.next` 在新请求头发出前就已反映待生效的模型选择。仅按 `(turn, seq)` 去重也被否决，因为模型、候选数与开关变化永远不会在当前回合重取，而永久已请求集合又会阻止重试；单一最近请求签名既不循环也不阻挡签名变化。

## Consequences

建议只出现在最新合格已完成回复下方，并在用户输入、新回合运行、设置或有效模型签名变化、或用户按当前签名收起时消失。跟随模式下切模型为当前回复取消并重生成一次；非空覆盖下会话模型切换不触发预测重取。显式激活立即发出真实用户消息，因此修订号、回合、签名、代次、焦点目标与 CAS 检查把风险限制在公开 API 之内。若 Host `submit()` 在自身状态机内拒绝提交，按输入框正常通知处理，插件绝不自动重试。

交叉链接的部分取代关系让原始历史逐字保留在兄弟记录的 `Superseded placement and adoption` 小节中，同时由本记录作为回合尾部放置与显式直发的现行依据。候选的浏览器本机持久化与当前轻量无边框视觉布局在本决策之上扩展，由 [梁神预测浏览器本机持久化与轻量建议列表](2026-12-25-liangshen-prediction-persistence.zh.md) 记录；收起与已消费发送现在会持久化 tombstone，使同签名在刷新后也不复活，而新回合与签名变化仍会拉取新建议。设置尚未完成水合（`isConfigReady` 为 false）时绝不清空已存记录也不触发预测；首个 ready 设置快照只初始化 track 基线而不清存储，之后同一会话内真实的开关或模型/数量修改仍清旧记录并重取。consumed tombstone 只在 `submit()` 无异常返回后写入，因此失败的 `insertText` 或抛错的 `submit()` 不会让已存候选丢失，刷新后仍可零 POST 恢复。增强预览、取消与带修订号防护的应用保持不变。
