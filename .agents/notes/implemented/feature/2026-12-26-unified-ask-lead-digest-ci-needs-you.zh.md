# Agent Note: 统一 Ask 版本校验、Lead 汇报合批与 CI 失败 Needs-you

Status: implemented

## Problem

需要人作答的提问此前在三类表面上没有统一身份契约：上报到 team-hub 的团队镜像卡提问、小队 Lead 观察到的子线程提问，以及后续的简报确认或预算审批等 Host 确认提问。若 Host 不校验 `askId` 与版本，迟到的点击或重复事件就可能答到另一道题，或把同一道题结算两次。与此同时，子线程结束通知一条接一条到达，可能把 Lead 拉进额外回合或打断其正在进行的回合；结束汇报经常省略验证证据而没有任何机制打回；在关联 GitHub 的看板卡片上，Agent 停止后 PR 的 CI 失败对看板不可见，既没有重试原会话，也没有被计为需要用户处理。参考原型是 alma `docs/lead.md` 第 3 节（记录于 `~/.agents/knowledge/alma.md` 第 41-49 行与 P1 优先级行）。

## Decision

- **一个带 `askId` 与 `version` 的统一 Ask 结构**：`UnifiedAsk` 包含 `askId`、`version`（从 1 起）、`source`（`question` | `approval` | `screen`）、`title`、`detail`、`code`、可选 `danger`、`createdAt`、可选 `sessionId` 与 `questions[]`（`id`、`header`、`question`、`multi`、`custom`、`options[]`）。`UnifiedAskLedger` 持有 open 中的提问和有界已关闭原因记录（上限 1024 条）。它的 `answer` 在任何调用方 await I/O 之前同步完成校验与状态迁移，因此同一时刻到达的两个回答不可能都赢；已关闭墓碑记录保留 `ask` 对象，使 `reopen(askId, receipt)` 只能凭匹配的 `Symbol` 凭据回滚失败的下游写入。`revise(askId, patch)` 原地递增 `version`，使 `askId` 不变时携带旧版本的回答被拒绝。
- **一套错误分类与 409 语义**：`UnifiedAskError` 将 `ask-stale`（未知或已退役的 `askId`）、`ask-version-mismatch`、`ask-already-answered`、`ask-not-pending` 映射为 HTTP 409；将 `ask-invalid-answer`（未知选项标签、重复选项、单选题多选、不允许的自定义文本、空作答项、条目数不符）映射为 HTTP 400，且不消耗仍处于打开状态的提问。
- **团队镜像卡接入**：`packages/dsh-task-board-team` 以同形重述 `src/core/ask.ts`（包之间绝不 import 对方 `src/**`，遵循 `src/core/contract.ts` 的重述惯例）。`QuestionRouter` 把每个上报 hub 的提问登记进以 `ask.askId` 为键的 `UnifiedAskLedger`（同时是 `PendingQuestionView.id` 与 `askId`），向 hub 发送 `ask_id` 与 `ask_version`，并在结算唯一一次之前按 `ask_id`、`ask_version` 与题目选项校验 WebSocket `question.answered` 事件。本机 Host 作答走 `POST /api/task-board-team/asks/answer`、`GET /api/task-board-team/asks`（均为仅回环路由）或扩展动作 `answer-question`：本机答赢时先结算本地等待者，再尽力撤回 hub 上的提问，让移动端与 Web 端收起提示。提供方摘要的 `pendingQuestions` 保留旧有 `id`/`question` 字段并新增 `askId`、`version` 与 `ask`。
- **team-hub 增量 `ask_id`/`ask_version` 与 409 `QUESTION_STALE`**：迁移 `0006_question_ask_version.sql` 新增可空列并回填 `ask_id = id` 与 `ask_version = 1`。创建接口接受可选的非空 `ask_id` 与正整数 `ask_version`（缺省为问题 id 与 1）并在 wire 视图中返回。成员作答接口 `POST .../answer` 接受可选 `ask_id`/`ask_version`：不匹配时在条件 `UPDATE` 之前以 409 `QUESTION_STALE` 拒绝，条件 `UPDATE` 的 `WHERE` 也带上 `ask_id` 与 `ask_version`；首答赢仍返回 409 `QUESTION_ALREADY_ANSWERED`，`question.answered` 事件携带 `ask_id` 与 `ask_version`。`PROTOCOL.md` 第 6 节、第 9 节与 `contract/questions.json`、`ws-events.json` 在协议 `1.0.0` 下记录这些增量可选字段。工具权限审批依然绝不进入 hub（`approval/request` 仍然不订阅）。
- **`dsh-agents` 的 Host 统一 Ask 表面与 P2-2 复用接缝**：规范模块是 `packages/dsh-agents/src/core/ask.ts`；`LeadReportMonitor` 持有同一个 `UnifiedAskLedger`，经回环与同源自检路由 `GET /dsh-agents/api/asks` 和 `POST /dsh-agents/api/asks/answer` 暴露（登记在冻结的 `DSH_AGENTS_ROUTE_PATHS` 中紧跟 `/state` 的位置）。`LeadReportMonitor.openAsk` 与 `ask` 供后续 Host 调用方（P2-2 的简报确认与预算询问）打开同样的统一 Ask 结构，并经同样的路由与 409 规则等待校验后的答案。
- **不打断回合、按角色分组的 Lead 摘要合批**：`LeadReportMonitor` 从 `subagent/start` 与 `subagent/end` 跟踪子代理运行并归属到根 Lead 会话（沿 `parentSession` 链向上解析，最多 16 跳），并且只对被跟踪的子线程拦截 `user-questions/request`——未跟踪会话直接交给 `next()` 不做任何改动。对被跟踪子线程的提问，monitor 打开统一 Ask（置为 `needs_you` 状态），并让 `next()` 与 `/asks/answer` 的结算并行竞争，因此本机 UI 应答链照常运行、先结算者生效；账本相应记为 `answered` 或 `withdrawn`。线程状态分为 `needsYou`（`needs_you`、`error`、`stopped` 或经 `markCiFailed` 标记 `ci_failed`）、`completed`（`done`）与 `running`（`working`）。变化为每个 Lead 调度一个不重排期的计时器（默认 8 000 ms）。flush 时，若之前排队的摘要消息 id 仍在 `agent.inbox.nextTurn` 中，就用 `agent.inbox.replace(pendingId, message)` 原地替换；否则用 `agent.send(message, 'next-turn', false)` 以不唤醒方式追加。只有 `agent.status === 'idle'` 才调用 `agent.wake()`，文本未变的摘要直接跳过，因此绝不向进行中的 Lead 回合 steer（`next-step`）或将其 abort。
- **证据契约与自动打回**：`src/core/lead-report.ts` 的 `evaluateEvidenceReport` 解析 `ran`、`showed` 与 `unverified` 三段（中英文标签，允许 Markdown 标题/加粗/列表前缀）。明确写 `none` 或 `无` 对 `unverified` 是有效内容，而段落为空或缺失才算缺证据。当 `stopReason === 'completed'` 且缺段时，monitor 递增 `evidenceReworks` 并调用 `subagents.sendMessage(leadAgent, childId, ...)`（兜底为子会话 `followup`）发出 `buildEvidenceReworkPrompt`，把该线程重新标为 `working`。自动打回每个运行周期最多 `DEFAULT_MAX_EVIDENCE_REWORKS = 1` 次，避免线程陷入死循环；若重报后仍缺段则保持 `done`，并在摘要中标注 `evidence missing: ...` 交给 Lead 处理。若打回投递失败，则恢复 `done` 并回退计数。
- **GitHub CI 失败计为 needs you 并自动回投原会话最多 3 次**：`dsh-task-board-github` 在 PR 元数据上存 `headSha`、`checks`、`checksCompleted`、`failedChecks` 与 `phase`（`review` | `merging` | `settled` | `ci_failed`），在 `GitHubTaskMetadata` 上存 `needsYou` 与 `ciFollowUp`。`checkPullRequestStatus` 读取 `listCheckRuns` 与 `getCombinedStatus`（`total_count === 0` 归一化为 `state: null`，避开 GitHub 空提交状态也返回 `pending` 的坑）；`summarizeChecks` 与 `resolvePullRequestCiProjection` 让 `ci_failed` 与 `needsYou` 在待完成重跑期间保持，直到检查通过或人主动清除。自动回投（`planCiFollowUp`）只在 `checks === 'failure'` 且 `allCompleted`（所有检查结束）时执行，经可选的 `host.sessions.followUp` 投递到卡片当前或最近执行会话：每个失败周期最多投递成功 `CI_MAX_FOLLOW_UPS = 3` 次，同一 `headSha` 绝不重复回投（记录 `sentHeadShas` 与 `lastHeadSha`；重复遇到只把 `stoppedWithoutNewRun` 标记一次且不递增次数），投递失败保持 `attempts` 不变并记录 `lastError`。检查通过或 PR 关闭/合并会清除 `needsYou` 并重置 `ciFollowUp`；动作 `dismiss-needs-you` 清除 `needsYou` 并记录当前提交的 `dismissedHeadSha`。已在 `done` 但 PR 仍 open 的卡片在 `syncRepository` 与 `syncTask` 中同样会被检查 CI needs-you，且不会被移出 `done`。`describeTask` 暴露 `{ needsYou, phase, checks }`，卡片装饰在需要时多渲染一枚 `github-badge` 的 `Needs you` 标签（`card.needsYou` 已补齐 zh、en、ru）。

交叉引用：本决策与 [Team delegation for squad members and CLI harnesses](../architecture/2026-12-19-agents-team-delegation.md)（拥有委派目标与成员简报）以及 [GitHub Issues as Task Board work items](2026-09-30-task-board-github-issues-integration.md)（拥有 issue 投影、标签、凭据与合并关闭规则）组合使用；两者既有决策均不被改变，看板列仍归看板所有。

## Interfaces and error codes

Host 作答端点失败时返回 JSON `{ ok: false, code, error }`。`dsh-agents` 使用标准 `AgentsErrorBody` 错误码 `ask-stale`、`ask-version-mismatch`、`ask-already-answered`、`ask-not-pending`、`ask-invalid-answer` 与 `ask-unavailable`（当 `makeAgentsRoutes` 在未传 monitor 的情况下被调用时返回 503，而 `apply` 挂载时永远会传）。`dsh-task-board-team` 在其 `/asks` 路由上返回相同的 `UnifiedAskError.code`。`replyFailure` 在通用错误映射之前处理 `UnifiedAskError`，确保 HTTP 状态码始终为 `error.status`（400 或 409），绝不塌缩成 500。

## Alternatives considered

- **只靠 hub 首答赢、不做 Host `askId`/`version` 校验。** hub 只看到自身的 `question_id`，不知道本地 Ask 是否已改版，也不知道本地是否重复提交；本机 UI 作答与重复 HTTP 作答都会绕开仅允许 member 调用的 hub 作答接口。Host 账本校验加 hub `ask_version` 校验才能同时堵住两条路径。
- **每个子线程结束立即用 `agent.followup` 或 `steer` 通知 Lead。** 立即 follow-up 会为每个事件排独立回合，steer 会进入 `next-step` 介入当前回合，二者都会打断或成倍增加 Lead 回合，而不是维持一份最新的状态摘要。原地替换待消费 `next-turn` 摘要并仅在空闲时唤醒可以避免打断进行中的回合。
- **只靠 Lead 模型自己判断证据是否齐全。** 纯提示词规则在模型忘记检查时无法保证证据打回。确定性的纯函数解析器检查三段内容并对线程发出一次机械打回；Lead 仍阅读摘要并可继续打回后续失败项。
- **CI 失败时把看板卡片移到 `failed` 或 `todo`，或在 pending 检查时重置重试预算。** 移动列会与看板的列门禁和人工移列规则冲突；pending 时重置预算会在推送与轮询之间造成无限重投循环。保留 `needsYou` 与 `phase: ci_failed` 元数据、在通过前保留 `attempts`，再加 `dismiss-needs-you`，既保住看板权威也把工作量封顶在 3 次。
- **把 `UnifiedAsk` 放进 `shared/` 再经 sync-shared 分发，而不是在两个包各放 `src/core/ask.ts`。** 新增 sync-shared 目标需要同步修改 manifest、`.gitignore` 与脚本基线，和无关的并行批次争抢同一批文件；本仓既有的提供方内部核心惯例就是同形重述（`src/core/contract.ts`）。两份 `ask.ts` 内容完全一致、均为纯模块，并分别在两个包内测试。

## Consequences

- 客户端与移动/Web 审阅人在 team-hub 提问和 Lead 子线程提问上得到统一的 `askId` + `version` 契约，过期或重复回答返回明确的 409 错误码，不再让 Agent 被重复结算。
- P2-2 已通过 `LeadReportMonitor.openAsk`/`ask` 与 `/dsh-agents/api/asks` 落地了阵型简报确认与预算询问，没有另建提问登记处——见 [阵型预设、异构 reviewer、测试 objectives 门禁、预算暂停与私有技能](2026-12-26-squad-formations-objectives-budget-private-skills.md)。
- Lead 以收件箱待消费顺序收到一条自包含的状态摘要而不会在回合中途被 steer；结束证据不全的子线程会收到一次自动的证据补报指令。
- GitHub CI 失败变成可见的 needs-you 项，并带有上限明确（每个失败周期最多 3 次、仅针对新 head 运行）的自动原会话重试；缺少 `sessions.followUp` 时也有清晰的降级。
- 旧版 hub 与旧版看板仍能工作：hub 创建/作答字段与看板 `sessions`/`describeTask` 成员都是可选且先探测的；旧版 hub 不带 `ask_id` 的 `question.answered` 事件仍按 `question_id` 匹配。

## Testing

单测与 PBT 覆盖位于 `packages/dsh-agents/tests/lead-report-monitor.spec.ts`（摘要分组、不打断运行中 Lead 的原地替换、空闲只唤醒一次、缺证据打回与中文标签、HTTP 409/400 路由、本机与 HTTP 作答竞争及 P2-2 `openAsk` 接缝）、`packages/dsh-task-board-team/tests/ask-unified.spec.ts`（统一视图结构、路由 200/400/403/409 语义、并发双答唯一胜者、过期 hub WS 事件、账本版本递增与凭据守卫回滚）和 `packages/dsh-task-board-github/tests/ci-needs-you.spec.tsx`（3 次封顶、同 sha 不重投、pending 门禁与通过重置、`done` 卡处理、能力缺失与投递失败降级、清除流程、`describeTask`/徽章以及 120 次 `shared/testing/pbt.ts` 计数预言机性质测试）。`team-hub/go/internal/hub/questions_test.go` 新增 `TestQuestionAskIdentityAndVersionAreChecked`，覆盖 `QUESTION_STALE` 409、首答赢 409、默认身份与 400 校验，并同步 `0006` 迁移计数门禁。
