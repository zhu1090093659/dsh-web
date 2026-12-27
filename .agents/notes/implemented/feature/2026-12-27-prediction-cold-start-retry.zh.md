# Agent Note: LiangShen prediction cold-start retry and one-click retry prompt

Status: implemented

## Problem

本地或慢速预测模型冷启动时，第一次 `/liangshen/prediction` 调用可能返回空候选（Host 超时或非 `stop` 结束）或失败（HTTP 错误、非 `ok` 响应体、网络异常）。早先的输入区辅助决策禁止任何自动模型重试，并用 `lastRequestedSignature` 去重，导致锚点一次失败或空结果后回合尾部什么都不显示，同签名的后续状态观察也绝不重新请求，用户实际上只能刷新页面重建内存去重状态。本 note 在非手动自动时机上部分取代 [LiangShen 输入区辅助](2026-12-25-liangshen-composer-assistance.zh.md)。

## Decision

重试策略放在浏览器端 `PredictionClientController`；`/liangshen/prediction` 仍每次 POST 只做一次有界 Host 模型调用（最大输出 4096 token、Host 截止 60s、浏览器客户端超时 66s），绝不在单次请求内循环调用模型。客户端把非中止的 HTTP 非 ok、`payload.ok !== true`、规范化后 `candidates` 为空（含 Host 超时或非 `stop` 空结果）以及非 `controller.signal.aborted` 引起的 fetch 异常统一视为可重试失败。本地/浏览器侧主动中止（`controller.signal.aborted === true`，包括草稿/回合/配置变化、detach、销毁或 66s 客户端截止）绝不自动重试。

在非手动自动时机（`turn`、`agents`、`agentsJobs`）下，某次尝试失败或返回空且 `attempt <= PREDICTION_MAX_AUTO_RETRIES`（`1`）时，控制器在 `PREDICTION_RETRY_DELAY_MS`（`2_000` ms）后最多调度一次自动重试，单个自动周期最多两次模型调用且绝不循环。退避期间 `lastRequestedSignature` 保持等于锚点签名，连续的 `observe`/`refreshConfig` 不会并发再发请求。定时器句柄保存在 `SessionTrack.retryTimer`，由 `abortInflight` 在草稿变为不可输入、签名/配置变化、`agents`/`agentsJobs` 门控重新阻塞、轨道 detach 或被逐出、控制器销毁时清除。定时器触发时校验定时器身份、轨道存活、无在途 `inflight`、签名未被收起，清掉 `lastRequestedSignature` 后以 `attempt + 1`、`force = false` 调常规 `evaluateTrack`，因此草稿可输入性检查、已存候选恢复与 `agents`/`agentsJobs` 门控都会重新执行。

若自动重试仍失败或为空，`scheduleRetryOrPrompt` 发布 `{ retry: true, pending: false }`（`visible: false`），`PredictionTurnTail` 复用紧凑操作卡按钮渲染 `data-testid="liangshen-prediction-retry"`、`aria-label` 为 `prediction.retryAria`、文案为 `prediction.retryGenerate`（`重试下一步建议` / `Retry next-step suggestions`；ru `Повторить следующие шаги`）。重试请求在途时发布 `{ retry: true, pending: true }`，按钮禁用并显示既有进行中文案。点击调用既有 `PredictionClientFace.request(sessionId)`：`request` 现在对非 manual 模式只在当前快照携带该会话匹配的 `retry: true` 且 `signature`/`draftRev`/`turn`/`seq` 未变、草稿可输入时才放行。该显式点击以 `force = true`、`attempt = 1` 运行，不再串接后续静默自动重试，成功即恢复可见候选，再失败则回到 `retry: true, pending: false` 让用户无需刷新就能继续点。`manual` 时机保持只点击才调模型的契约：绝不自动重试，失败/空结果回到原有 `manual: true`「生成下一步建议」按钮。重试提示状态只存在内存里，绝不写进带版本号的 `localStorage` 信封，因此页面重载仍按原逻辑零 POST 恢复已存成功候选。

## Testing

客户端测试使用确定性的 `vi.useFakeTimers()` 配合 `vi.advanceTimersByTimeAsync` 与 `flushMicrotasks`，固定 `PREDICTION_MAX_AUTO_RETRIES = 1` 与 `PREDICTION_RETRY_DELAY_MS = 2_000`。覆盖：首个空结果只在满 2s 退避后自动重试一次并成功；HTTP 500 加非 `ok` 响应体耗尽两次尝试后，重复 `observe`/`refreshConfig` 与额外 60s 假时间都不再加请求，显式 `request('s1')` 带 `pending` 状态恢复候选；改草稿与 `dispose()` 立即清除待执行重试定时器并令假定时器计数为 0；`agentsJobs` 退避期间新起后台任务会取消定时器并等任务结束才生成。更新后的多回合失败与签名矩阵测试断言每次两轮上限及签名变化后恢复。66s 客户端超时测试仍固定本地中止后零自动重试，manual 空结果测试仍固定不自动重试。`prediction-ui.spec.tsx` 验证重试按钮文案、`aria-label`、空闲可点状态与点击恢复候选。包内 vitest、typecheck、lint 与 test-standards 门禁均通过。

## Alternatives considered

在 Host `/liangshen/prediction` 处理器内部重试被否决。把多次模型调用藏进一个路由请求会隐性拉长或叠加 60s 模型预算，复杂化调用方中止语义，并让调用方看不到实际 provider 花费。保留 Host 单次预算并在浏览器显式重试，能维持精确的每次截止时间与可观测请求次数。

无上限或长链条自动重试直到非空被否决。持续故障的 provider 或本就会产出 `candidates: []` 的提示会无限烧 token 与网络。短退避后只做一次自动重试既覆盖冷启动恢复，又把单轮自动花费硬封顶为两次调用。

只做一键重试提示而完全不自动重试被否决为唯一方案。冷启动延迟通常几秒内就消失，静默单次重试能让大多数情况无感恢复；一键按钮保留为两次尝试都失败后的确定性兜底。

保留刷新页面作为恢复路径被否决。刷新会连带丢弃输入区与界面状态，把一次性 provider 抖动变成用户手工劳动；原地恢复或原地按钮消除了对刷新的依赖。

## Consequences

非手动时机的冷启动瞬时失败与空结果无需刷新页面即可自愈，最多多花一次自动模型调用；若两次尝试都失败，用户在最新合格回复下拿到原地一键重试按钮。失败后不再需要靠刷新页面清内存里的 `lastRequestedSignature`。本 note 对非手动自动时机取代 [LiangShen 输入区辅助](2026-12-25-liangshen-composer-assistance.zh.md) 中的「绝不自动重试或重复模型调用」与「未变化的失败或空结果不自动重试」条款；Host 单次预算、本地中止不自动重试、候选绝不自动发送与 `manual` 只点击调用契约均保持不变。
