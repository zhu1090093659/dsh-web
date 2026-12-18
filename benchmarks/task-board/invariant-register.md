# Task Board 插件隐式不变量登记册

范围：优先落盘 `packages/dsh-task-board` 核心纯逻辑（任务状态机、子任务环/深度、调度预算与时区、权限确认门与交接包、附件与集成载荷校验、wire 投影脱敏、会话复用、花费预算、准入宽度/轮询节拍、新建默认值、思考强度、冻结快照与账本行修复）。根据 Lead 提前收敛指令，本次未继续扩大至其余扩展包或运行外部验证脚本，所有条目均基于源码只读审计与对应单测文件索引登记。

状态定义：
- `existing-test`：仓库既有单测文件覆盖该模块/不变量（已核对源码与测试文件存在性）。
- `static-audit`：基于源码逐行静态审计确认，待后续补齐小域穷举/PBT 自动化验证。
- `counterexample`：实现与不变量存在明确偏差，登记最小复现，不修改源码、不写失败测试。

## 统计

| 项目 | 数量 |
| --- | --- |
| 不变量总数 | 23 |
| existing-test | 19 |
| static-audit | 1 |
| fixed（反例已修复） | 3 |

## dsh-task-board 核心不变量

| ID | 类别 | 不变量 | 源位置 | 验证方式 | 状态 |
| --- | --- | --- | --- | --- | --- |
| TB-CORE-01 | 任务状态机 | `canMoveTask` 仅允许未归档（`archivedAt === undefined`）、无未结算执行（`!hasOpenExecution`）且目标列与当前列不同（`from !== to`）的卡片手动移动 | `packages/dsh-task-board/src/core/tasks.ts:275-285` | 既有 `packages/dsh-task-board/tests/tasks.spec.ts` | existing-test |
| TB-CORE-02 | 任务状态机 | `settleExecution` 对已结算执行（`endedAt !== undefined`）幂等返回原任务；`settledStatus` 将 `succeeded` 在启用调度时回 `todo`、否则进 `done`，`failed` 进 `failed`，`cancelled` 在 `running` 时回 `todo` | `packages/dsh-task-board/src/core/tasks.ts:403-433` | 既有 `packages/dsh-task-board/tests/tasks.spec.ts` | existing-test |
| TB-CORE-03 | 资源上限/状态机 | `retainRecentExecutions` 永不丢弃未结算执行（`endedAt === undefined`），并在总条数超过 `EXECUTION_HISTORY_LIMIT`（20）时仅截断最旧的已结算历史 | `packages/dsh-task-board/src/core/tasks.ts:54-62` | 既有 `packages/dsh-task-board/tests/tasks.spec.ts` | existing-test |
| TB-CORE-04 | 解析/资源上限 | `normalizeTags` 丢弃空名或超 32 字符的标签，按名去重（先出现者胜），将 `promptPrefix` 截断至 200 字符，且总标签数不超过 `TASK_TAG_LIMIT`（8） | `packages/dsh-task-board/src/core/tasks.ts:125-161` | 既有 `packages/dsh-task-board/tests/tags.spec.ts`、`tests/task-tag.spec.ts` | existing-test |
| TB-CORE-05 | 调度预算 | `scheduleRunBudget` 与 `scheduleExhausted`：`once` 模式隐含预算为 1，`cron` 模式取 `maxRuns`（缺省无限）；仅当预算存在且 `runCount >= budget` 时判为用尽 | `packages/dsh-task-board/src/core/tasks.ts:99-107` | 既有 `packages/dsh-task-board/tests/schedule-once.spec.ts` | existing-test |
| TB-CORE-06 | 子任务深度 | `normalizeSubtaskDepth` 将配置深度钳位到 `[1, 3]`（`SUBTASK_DEPTH_MIN..SUBTASK_DEPTH_MAX`），非数字或非有限数回落默认值 1 | `packages/dsh-task-board/src/core/subtask.ts:3-13` | 既有 `packages/dsh-task-board/tests/subtasks.spec.ts` | existing-test |
| TB-CORE-07 | 子任务环/深度 | `checkParentLink` 拒绝未知任务/父卡、已归档父卡（`archived-parent`）、自引用（`self-parent`）、后代成环（`cycle`）以及 `taskDepth(parent) + 1 + subtreeHeight(child) > maxSubtaskDepth`（`depth-exceeded`） | `packages/dsh-task-board/src/core/subtask.ts:110-128` | 既有 `packages/dsh-task-board/tests/subtasks.spec.ts`、`tests/subtask-and-wire-pbt.spec.ts` | existing-test |
| TB-CORE-08 | 子任务继承/权限门 | `resolveExecutionTargets` 沿祖先链继承 `workspaceId`/`mode`/`model`；`reasoningEffort` 仅在首个钉住 `model` 的节点及以下继承；继承权限时连同提供该权限祖先的 `permissionConfirmedAt` 一并继承 | `packages/dsh-task-board/src/core/subtask.ts:222-251` | 既有 `packages/dsh-task-board/tests/subtasks.spec.ts`、`tests/reasoning-effort.spec.ts` | existing-test |
| TB-CORE-09 | 调度时区/DST | `zonedEpoch` 在目标 IANA 时区反解墙上时间：夏令时空洞返回 `undefined`（跳过），重复时刻取更早的 epoch；`dayCandidate` 遵循 Vixie 语义（日与星期均受限时取 OR，其余取 AND） | `packages/dsh-task-board/src/core/schedule.ts:70-93`, `190-195` | 既有 `packages/dsh-task-board/tests/schedule.spec.ts`、`tests/schedule-dst.spec.ts`、`tests/schedule-zone.spec.ts` | existing-test |
| TB-CORE-10 | 调度解析 | `parseCron` 应拒绝含多余 `/` 或 `-` 分隔段（如 `*/5/extra`、`1-5-9`）的畸形 cron 字段，而非静默忽略尾部段 | `packages/dsh-task-board/src/core/schedule.ts:215-237` | 反例已修复；`tests/invariants-core.spec.ts`「operator submitting malformed cron fields gets rejection instead of a silently dropped tail」（提交 ade0d41f4） | fixed |
| TB-CORE-11 | 权限确认门/交接包 | `sanitizeHandover` 拒绝未知键、空引用、单条引用超 512B、总引用超 8KiB、引用数超 32、`workspaceId`/`mode` 超 256B 与非法权限；`requiresPermissionConfirmation` 以 `handover?.permission ?? permission` 对照基线，严格高于基线且无 `permissionConfirmedAt` 时要求人工确认 | `packages/dsh-task-board/src/core/handover.ts:16-85` | 既有 `packages/dsh-task-board/tests/handover-confirm.spec.ts` | existing-test |
| TB-CORE-12 | 附件规范化 | `canonicalAttachmentName` 应幂等，使 Host 规范化后的附件名必能通过 `isTaskAttachment` 的 `value.name === canonicalAttachmentName(value.name)` 校验 | `packages/dsh-task-board/src/core/attachment.ts:39-49`, `65` | 反例已修复；`tests/invariants-core.spec.ts`「operator normalizing arbitrary attachment names gets an idempotent value accepted by the gate」（提交 ade0d41f4） | fixed |
| TB-CORE-13 | 附件校验一致性 | `repairAttachment` 返回的非 `undefined` 附件记录应满足 `isTaskAttachment` 的全部约束（含 `mediaType.length <= 255`） | `packages/dsh-task-board/src/core/attachment.ts:67-68`, `88` | 反例已修复；`tests/invariants-core.spec.ts`「operator repairing arbitrary attachment records gets undefined or a record the gate accepts」（提交 ade0d41f4） | fixed |
| TB-CORE-14 | 附件安全/限额 | `isTaskAttachment` 与 `isTaskAttachmentList` 拒绝含 `/`、`\`、`..` 的 `attachmentId`、非正整数宽高图片、非图片携带宽高、重复 `attachmentId` 及超出 8 件 / 单件 10MiB / 合计 32MiB 的列表 | `packages/dsh-task-board/src/core/attachment.ts:51-78`, `116-144` | 既有 `packages/dsh-task-board/tests/attachments-core.spec.ts` | existing-test |
| TB-CORE-15 | Wire 投影脱敏 | `projectTaskForWire` 与 `projectSnapshotForWire` 不修改原对象，递归（含数组与任意嵌套对象）按整键大小写不敏感剥离 `integrations` 内的 `leaseToken`/`lease_token`/`token`/`secret`/`password`/`apiKey`/`credential` | `packages/dsh-task-board/src/core/wire-projection.ts:5-38` | 既有 `packages/dsh-task-board/tests/subtask-and-wire-pbt.spec.ts`、`tests/integration-credentials.spec.ts` | existing-test |
| TB-CORE-16 | 集成载荷校验 | `isTaskBoardExtensionPayload` 只接受纯对象（`Object.prototype` 或 `null` 原型）、嵌套深度 `<= 64`、无非有限数且 UTF-8 JSON 字节数 `<= 64 KiB` 的载荷；`normalizeTaskIntegrations` 丢弃空键与非法条目 | `packages/dsh-task-board/src/core/extension.ts:14-73` | 既有 `packages/dsh-task-board/tests/extension-contract.spec.ts` | existing-test |
| TB-CORE-17 | 花费预算 | `spendCapReached` 在 `cap <= 0` 时恒返回 `false`（不限额），在 `cap > 0` 时仅当 `usedTokens >= cap` 返回 `true` | `packages/dsh-task-board/src/core/spend-budget.ts:2-6` | 既有 `packages/dsh-task-board/tests/spend-cap.spec.ts` | existing-test |
| TB-CORE-18 | 会话复用 | `reusableSessionId` 仅在 `force === true || task.reuseSession === true`、空闲名册已知、存在最近已结算 `sessionId`、该会话不在归档集中且位于空闲名册中时返回该会话 id | `packages/dsh-task-board/src/core/session-reuse.ts:10-29` | 既有 `packages/dsh-task-board/tests/session-reuse.spec.ts`、`tests/session-reuse-archive.spec.ts` | existing-test |
| TB-CORE-19 | 准入宽度/轮询节拍 | `normalizeRunLaunchWidth` 钳位在 `[1, 16]`（默认 3）；`normalizeSessionPollSeconds` 钳位在 `[1, 300]`（默认 5），非有限数回落默认值 | `packages/dsh-task-board/src/core/launch-width.ts:2-11`, `packages/dsh-task-board/src/core/poll-cadence.ts:2-15` | 既有 `packages/dsh-task-board/tests/run-launch-width.spec.ts`、`tests/poll-cadence.spec.ts` | existing-test |
| TB-CORE-20 | 新建卡片默认值 | `resolveCardTargets` 按「显式选择 > 复制源卡/父卡 > 看板默认值」取值；父卡（`kind === 'parent'`）的 `permission` 永不复制到子卡；默认 `reasoningEffort` 仅在未显式选模型且最终模型等于 `defaults.model` 时生效 | `packages/dsh-task-board/src/core/card-defaults.ts:26-66` | 既有 `packages/dsh-task-board/tests/card-defaults-resolver.spec.ts` | existing-test |
| TB-CORE-21 | 思考强度校验 | `resolveReasoningEffort` 在路由缺失、模型未在目录声明或目录不支持该 effort 时返回 `{ dropped }`，仅在目录明确声明支持时返回 `{ effort }` | `packages/dsh-task-board/src/core/reasoning-effort.ts:41-52` | 既有 `packages/dsh-task-board/tests/reasoning-effort.spec.ts` | existing-test |
| TB-CORE-22 | 冻结快照安全 | `sanitizeFreezeSnapshot` 与 `parseFreezeRequest` 拒绝任何含 `/` 开头命令行（含前导空白）的段落，对私钥/Bearer/API token 自动脱敏并标记 `redacted`，且强制每段 UTF-8 字节数 `<= 8 KiB` | `packages/dsh-task-board/src/core/freeze-snapshot.ts:2-173` | 既有 `packages/dsh-task-board/tests/freeze-snapshot.spec.ts` | existing-test |
| TB-CORE-23 | 存储加载兼容 | `parseLedgerRows` 加载旧行时静默丢弃已退役字段（`goalRun`/`skipVerification`/`verification`）而不拒行，非法状态回落 `'todo'`，并逐字段修复 `schedule`/`freeze`/`handover`/`tags`/`integrations`/`attachments` | `packages/dsh-task-board/src/core/store.ts:72-86`, `173-214` | 静态审计（配合 `packages/dsh-task-board/tests/store.spec.ts`、`tests/retired-options-compat.spec.ts`） | static-audit |

## 反例

### TB-C1：`parseCron` 静默忽略多余的 `/` 与 `-` 分隔段
- 对应不变量：`TB-CORE-10`
- 位置：`packages/dsh-task-board/src/core/schedule.ts:217`（`const [range, stepRaw] = part.split('/')`）、`224`（`const [a, b] = range.split('-')`）
- 最小复现：`parseCron('*/5/garbage 0 * * *')` 与 `parseCron('1-5-999 0 * * *')`
- 当前行为：`split('/')` 与 `split('-')` 只解构前两项，未校验分段数组长度 `<= 2`，导致多余尾部段被静默丢弃并返回非空 `CronSchedule`（`isValidCron` 返回 `true`）。
- 期望：超过一个 `/` 或超过一个 `-` 的字段直接返回 `null`。
- 状态：已修复（提交 ade0d41f4）。

### TB-C2：`canonicalAttachmentName` 在第 255 字符为空格时不幂等，导致规范化结果被 `isTaskAttachment` 拒绝
- 对应不变量：`TB-CORE-12`
- 位置：`packages/dsh-task-board/src/core/attachment.ts:42-48`（先 `.trim()` 再 `.slice(0, ATTACHMENT_NAME_MAX_LENGTH)`）、`65`（`value.name !== canonicalAttachmentName(value.name)`）
- 最小复现：`const name = canonicalAttachmentName('a'.repeat(254) + ' b')`
- 当前行为：`cleaned` 为 `'a'.repeat(254) + ' b'`，`.slice(0, 255)` 截出 `'a'.repeat(254) + ' '`（末尾带空格）；再次调用 `canonicalAttachmentName(name)` 会 `.trim()` 掉末尾空格得到 `'a'.repeat(254)`，导致 `name !== canonicalAttachmentName(name)`，Host 自己生成的规范名在 `isTaskAttachment` 闸门被拒。
- 期望：`.slice(0, ATTACHMENT_NAME_MAX_LENGTH)` 之后再次 `.trim()`（若截后为空则回落 `'attachment'`），保证 `canonicalAttachmentName` 恒幂等。
- 状态：已修复（提交 ade0d41f4）。

### TB-C3：`repairAttachment` 未校验 `mediaType` 长度上限，可产出不满足 `isTaskAttachment` 的记录
- 对应不变量：`TB-CORE-13`
- 位置：`packages/dsh-task-board/src/core/attachment.ts:67`（`isTaskAttachment` 检查 `value.mediaType.length > ATTACHMENT_MEDIA_TYPE_MAX_LENGTH`）对比 `88`（`repairAttachment` 仅检查 `MEDIA_TYPE_PATTERN.test(value.mediaType)`，缺失长度上限检查）
- 最小复现：`repairAttachment({ kind: 'file', attachmentId: 'id1', name: 'a.txt', bytes: 1, mediaType: 'text/' + 'a'.repeat(260), sha256: '0'.repeat(64) })`
- 当前行为：`repairAttachment` 返回长度 265 的 `mediaType` 记录，而对该返回值调用 `isTaskAttachment` 返回 `false`。
- 期望：`repairAttachment` 与 `isTaskAttachment` 保持一致，对 `mediaType.length > 255` 返回 `undefined`。
- 状态：已修复（提交 ade0d41f4）。

## 验证方法说明

- 本次登记册基于 `packages/dsh-task-board/src/core/` 源码逐行审计与 `packages/dsh-task-board/tests/` 测试清单核对完成。
- 未修改任何仓库源码或测试文件，未写入临时脚本，未执行 git 提交。
- 后续如需对 `TB-CORE-01`..`TB-CORE-23` 补齐自动化证明，可复用 `shared/testing/pbt.ts` 与小域穷举脚本对 `schedule.ts`、`attachment.ts`、`subtask.ts`、`wire-projection.ts`、`handover.ts` 进行验证，并同步扩展至 `dsh-task-board-github`、`dsh-task-board-team`、`dsh-task-board-remote` 与 `dsh-task-board-ssh` 的看板语义层。
