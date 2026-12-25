# Agent Note: 梁神预设的计划模式审批执行门禁

Status: implemented

## Problem

上游 plan mode 明确定位为引导而非强制：其契约保持所有工具可调用，依靠 `plan:policy` 提示词文本要求模型不要编辑文件、执行 shell 或派发实现工作。模型一旦忽略或误读该文本，就能直接调用 `write`、`bash` 或 `subagent`。若按模式隐藏或移除工具，会改变 wire 与 SDK 的工具声明，破坏提示词前缀缓存复用，而梁神预设刻意让整个会话保持工具面稳定。门禁还必须在用户批准 `exit_plan_mode` 或执行 `/plan off` 时立即解锁，不能靠重新推导工具结果或等待未提交选择落盘来决定。

## Decision

现有 `dispatch-guard` 行（`presets/liangshen/dispatch-guard.mjs`）沿用其原本那一次 `ctx.tools.guard()` 注册来强制计划审批，不新建插件、不使用 `tools.restrict`、不改 schema，也不依赖任何 `auto-router` 包。`inject` 仍只声明 `tools`；可选服务一律通过 `get` 探测读取，因此缺少这些服务的宿主仍能挂载该行。行上的 `enabled: false` 开关继续关闭整行守卫。

有效计划状态在每次调用时经 `planMode.get(agent)` 读取。来源按优先级探测：首先是经 `agentPresets.serviceFor(agent, 'planMode')` 取得的预设隔离控制器，其次是 `agent.ctx` 上的 `planMode`（优先 `get('planMode')`，兼容读取 `.planMode` 属性），最后是行上下文的 `ctx.get('planMode')`。每个来源内部各自计算 `pending ?? active`——有布尔 `pending` 取 `pending`，否则取布尔 `active`——第一个返回有效布尔的来源立即决定结果。只有服务或 `get` 缺失、抛错，或两者均无布尔值时才跳过该来源；所有来源都被跳过则门禁 fail-open（放行）。绝不跨来源先扫 `pending` 再考虑 `active`，也不再假设只有一个控制器持有 pending 意图：宿主根域 `planMode` 与预设隔离 `planMode` 是两个独立的 `PlanModeController` 实例，各有独立的 `pendingIntents` WeakMap（仅共享 `active` 背后的引用计数 `plan` 投影），可能同时持有相互冲突的 pending 标记。预设隔离来源居首是因为预设 `planning` 组隔离了 `planMode`：按官方 preset-registry 契约，组外普通 `agent.ctx` 与兄弟行上下文查到的是宿主根域实例，既收不到预设 `/plan` 或 `exit_plan_mode` 的 pending 意图，也可能保留自身过期状态。`serviceFor` 居首因此保证预设 `pending: false` 胜过宿主过期 `pending: true`、预设 `pending: true` 胜过宿主过期 `pending: false`，且都无布尔 `pending` 时预设 `active: false` 胜过宿主 `active: true`。

有效计划状态为 `true` 时采用默认拒绝白名单。`DEFAULT_PLAN_READONLY_TOOLS` 放行 `run_code`、`read`、`read_image`、`grep`、`glob`、`web_search`、`web_fetch`、`skill`、`session_search`、`session_event_search`、`session_trace`、`session_event_trace`、`session_event_read`、`list_agents`、`cache_warmup_result`、`fact_register`、`dispatch_ledger`、`ask_user_question` 与 `exit_plan_mode`；行配置 `planReadonlyTools` 为数组时替换该清单。`str_replace_editor` 从不靠清单命中放行，只在 `args.command` 严格等于 `'view'` 时通过。其余一切名字——内置写入、shell、工作树与终端工具、`subagent*` 与 `agents_delegate`、团队、任务板、MCP、浏览器与 ssh 工具、`todo_write`、goal 工具、`tool_activate` 以及任何未来或未知工具——都以 `PLAN_APPROVAL_REQUIRED` 原因串拒绝。`run_code` 保持放行，因为程序内每个 `tools.<name>` 绑定都经 `executor.prepare` 与 `checkGuards` 以自身工具名派发，内部写入与派发调用都会命中本守卫。解锁发生在官方 `exit_plan_mode` 返回 `approved: true`（唯一写入 `active: false` `pendingIntents` 的分支）时，或 `/plan off` 记录 `pending: false` 或落盘 `active: false` 时；被拒绝、关闭或中断的评审从不写入该 pending 退出，门禁保持关闭。

在 `dispatchDenialReason` 内，被委派调用方的 `DELEGATED_CALLER` 判定最先执行，计划门禁第二，纯等待 `ACTIVE_CHILD_SLEEP_FORBIDDEN` 判定第三。计划未激活（含一切 fail-open 情形）时，第一与第三判定返回的字串与此前逐字节一致。

插件设置卡片新增三个 volatile 字段。`autoEnterPlanMode`（默认 `true`，还受总开关 `enabled` 约束）与 `planApprovalThreshold`（默认 `0.5`，接受 `0.1–0.9` 的闭区间）由 `liangshenWorkflow.get()` 服务发布，每次读取都直接解析当前 Config，避免可选的 auto-router 捕获过期值。`planApprovalGuard`（默认 `true`）经 preset 覆盖层映射为现有守卫行的 `planApprovalEnabled`；关闭它只抑制计划批准检查，不影响被委派调用方与活跃子代理等待两项检查。auto-router 将 `plan_approval_prob` 与服务阈值比较，并且只在组合预设严格为 `liangshen` 的会话中消费服务开关。

## Testing

`tests/dispatch-guard.test.ts` 覆盖白名单成员、各被拒工具族、放行的读取与评审工具、`str_replace_editor` 的 `view` 门控、按工具名拦截 PTC 嵌套调用、`pending ?? active` 组合与状态迁移、`agent.ctx` 优先与 `ctx.get` 回退、抛错时 fail-open、`serviceFor` 预设来源优先、与相反宿主 `pending`/`active` 冲突下的逐来源 `pending ?? active` 判定及回退链、与 `DELEGATED_CALLER` 和 `ACTIVE_CHILD_SLEEP_FORBIDDEN` 的判定顺序、自定义 `planReadonlyTools`，以及不调用 `restrict`。`tests/plan-approval-gate.test.ts` 挂载真实的 Cordis `ToolsService`、native 根注册表、预设 scope 与隔离 `planMode` 域，通过 `tools.execute` 验证被拒工具函数体未执行、放行工具确实执行、宿主 `active` 仍为 true 时预设 pending 退出照样解锁、工具目录与 `ToolStep` 声明全程不变、销毁守卫 fiber 后恢复执行。交付门禁运行包 Vitest、`tsgo` 类型检查与构建、`scripts/verify-docs.mjs`、`scripts/test-standards.mjs`、`scripts/emoji-audit.mjs` 以及改动源码上的 `oxlint`。

`src/index.test.ts` 与 `src/composition.test.ts` 覆盖新增 volatile 默认值、阈值边界、含总开关的动态工作流服务快照，以及 `planApprovalEnabled` 映射。`tests/settings-card.spec.tsx` 覆盖字段顺序、布尔编辑与重置、数值边界接受、非法及非有限草稿、保存、放弃与继承默认值；语言审计检查 zh、en、ru 键集一致。

## Alternatives considered

在计划模式期间施加 `ctx.tools.restrict({ deny: [...] })` 被否决，因为 `restrict` 会把工具从该作用域可见注册项与 SDK 绑定中隐藏：进出模式会改变工具声明，破坏梁神的恒定目录契约与前缀缓存复用，任务也明确禁用 `tools.restrict`。`tools.guard` 拒绝则完整保留每个 schema 与目录项，并对 `tools/pre-execute` 监听器保持单调不可逆。

把守卫行移动或复制到 `planning` 隔离组内以便 `ctx.get('planMode')` 直接解析预设控制器，被否决。移动现有行会改变顶层组合契约，且 `agent.ctx` 仍在隔离域之外；挂载第二个守卫行则会注册两个守卫回调，每次调用执行两遍。在现有顶层行内探测 `agentPresets.serviceFor` 只用一次守卫、不动组合布局就能拿到精确的预设控制器。

在守卫内部维护私有映射追踪 `exit_plan_mode` 结果而不读 `planMode.get` 被否决。私有镜像必须重复实现审批分类（`approved: true` 与反馈意见或关闭评审之别）、处理 `PLAN_REVISION_REQUESTED` 与取消，还会漏掉 `/plan off`、会话恢复与 fork 语义，而这些都是官方 `PlanModeController` 已拥有的状态。读取 `planMode.get` 直接复用控制器自己的 `pendingIntents` 与持久投影。

沿用纯提示词 `plan:policy` 约束（上游立场）或只读落盘 `active` 不看 `pending` 被否决。纯提示词约束下所有写入和派发工具仍可调用。只读 `active` 会忽略开放回合内已批准的退出与显式 `/plan off`，直到下一次 pre-step 落盘才生效，也会漏掉排队的 `/plan` 进入意图，导致用户选择退出计划模式后仍被拦截。

先跨所有可达控制器扫描布尔 `pending`、都找不到再看 `active` 的做法被否决：它假设只会有一个控制器持有 pending 意图，而宿主根域与预设隔离两个控制器并存时该假设不成立——陈旧的宿主 `pending: true` 会压过预设更新的 `pending: false`，使用户获批后仍被锁死。按「预设优先」逐来源计算 `pending ?? active` 让单控制器状态自洽，并由真正承载梁神计划切换的控制器先决定。

把这些开关放在独立的全局 auto-router 设置页被否决：工作流由梁神拥有，拆分控制项会让预设边界更难理解，也不能为其他预设提供价值。字段留在梁神卡片中，只通过一个小型可选服务发布两项路由消费值，既保留归属，又不让 preset 反向依赖路由插件。

## Consequences

梁神预设的计划模式从纯提示词建议变成强制的执行边界，而 wire 工具列表、SDK 声明、系统提示段与守卫注册接缝均保持不变。路由消费的开关与阈值修改在下一次需要判定的 pre-step 生效；守卫组合修改与其他 preset 塑造字段一样，对之后新建的会话生效。获批计划与显式 `/plan off` 在下一次工具调用即解锁实现操作，无需等下一次 pre-step，即使宿主控制器同时持有相反的过期 pending 标记也一样生效。fail-open 契约是有意且边界清晰的：若所有探测下 `planMode` 都缺失或抛错，本行无法得知计划模式激活而放行调用，以免退化的计划服务把会话锁死，这与本文件其他守卫探针的 fail-open 语义一致。本守卫只约束模型工具调用，不替代宿主文件系统权限或 PTC 沙箱。放行 `run_code` 外壳让程序批量发起调用时，内层每个 `tools.<name>` 调用仍逐一按自身工具名经过本守卫；`run_code` 与本守卫都不构成独立的安全沙箱，模型工具调用之外的宿主权限与沙箱策略仍是执行边界。关闭 `dispatch-guard` 行上的 `enabled` 会同时关闭主控专用工具、纯等待与计划审批三项检查。
