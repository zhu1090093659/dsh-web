# Agent Note: 梁神输入框预测与 Prompt 增强

Status: implemented

## Problem

梁神工作流改动只影响规划与派发，没有给输入框增加能力。回复结束后用户仍看不到下一条指令建议，已有 Prompt 也没有安全的增强入口。补齐的能力不能自动发送预测、覆盖较新的输入、把模型凭据暴露给浏览器，或改变其他预设组合的会话。

## Decision

能力与其设置都归现有 `dsh-liangshen` 包。`autoPlanEntry` 与 `planApprovalGate` 默认 `true`，`promptPrediction` 与 `promptEnhancement` 默认 `false`，`predictionCandidates` 默认 `3`、接受 1 到 3 的整数。Host 通过 `liangshenWorkflow.get()` 暴露实时解析后的 volatile 设置。本地 auto-router 只在梁神场景读取 `autoPlanEntry`，`planApprovalGate` 经预设重声明写入现有 dispatch guard；关闭后者仍保留子代理调用主控工具的限制与运行中子代理纯等待守卫。

预测只在 running 到 settled 的迁移、草稿为空且处于 plain 可编辑状态时启动。客户端按回合去重、记录 `draftRev`，状态变化时 abort，并拒绝过期响应。采用候选通过公开且带修订号防护的 `inputActions.insertText`，绝不调用 submit。鼠标、`Alt+Up` / `Alt+Down`、`Alt+Enter` 与 `Esc` 共用同一控制器；IME 组合输入与打开的菜单不被截获。

增强是对非空、无引用 occurrence 的纯文本草稿执行的显式操作。Host 返回保留原意、语言、约束与标识符的完整改写。客户端并排展示原文和增强文，期间不修改草稿。应用时再次核对会话、预设、文字、修订号与 phase，再调用公开 `inputActions.setDraft`，绝不提交。编辑后才返回的结果已过期，不能替换新草稿。

两条 Host 路由都要求 Web 鉴权，并用会话现有 provider/model 调用 `ctx.llm.prepareCall`。Host 拒绝 durable `header.agentPreset` 不是 `liangshen` 的会话，客户端独立检查官方 `useProjection('agentPreset')`，以 `projectionValues.agentPreset` 为回退，识别失败即关闭。增强优先读取实时 Agent 的 `model.current()`，再回退到 `requestHeader`，因此空白会话在首个请求前也能增强。预测还要求有界最近事件窗口内存在已结束回合。请求体、上下文、输出、候选数、并发与超时均有上限；浏览器拿不到 provider 凭据，也没有独立模型端点。

用户文案归包内 zh/en 字典与 `dsh-i18n` 的集中 ru 镜像。输入框控件只使用官方 slot 与 InputActions 契约，不读取或改写私有 Lexical 状态。

## Testing

聚焦测试覆盖 running 到 settled 触发、空草稿与权限条件、按回合去重、采用候选不 submit、键盘与 IME、过期响应和 draftRev 防护、Host 与 client 双侧拒绝非梁神、路由鉴权、有界模型上下文与销毁。增强测试覆盖只预览不写入、修订号未变才可应用、过期草稿、引用 occurrence 与 abort。包内 605 个测试通过，全仓 typecheck、lint、build、test、test-standards、文档、i18n、emoji、运行时依赖与 aggregate 门禁通过。隔离真实 DSH Web GUI 验证了运行中不显示预测、回合结束返回 3 条模型候选、采用只填草稿、增强预览与应用均不发送、五项设置显示并保存，以及标准会话不出现输入框控件或请求。验收后已回收探测宿主、浏览器标签、凭据副本与 scratch home。

## Alternatives considered

新建独立工作流插件被否决，因为它会把同一预设的设置和生命周期拆到多个包，并重复梁神已有集成接缝。能力留在 `dsh-liangshen`，复用官方 Host LLM、WebRoute、slot 与 InputActions 服务。

在助手仍运行时生成建议，或持续补全半句草稿的方案被否决。运行中预览会与回答竞争并打扰当前回合，片段补全也会让采用与过期判断含混。因此触发点是已结束回合的空草稿，每条建议都是完整指令。

自动发送预测或增强返回后立即替换草稿被否决。两条路径都要求用户明确操作，增强在应用时还必须再次确认文字与修订号未变。

为简化替换而读取私有 Lexical 编辑器被否决。私有节点会把插件耦合到 shell 内部实现，并可能丢失 chip 或 quote。公开 slot 属主值与带修订号防护的 InputActions 是唯一编辑器边界。

## Consequences

预测与增强只在对应 opt-in 功能被使用时产生模型费用。建议和改写质量取决于模型；空结果或拒绝结果让输入框保持原样。WebServer、session、预设或 LLM 服务缺失时能力关闭，不回退到浏览器凭据。`planApprovalGate` 改动作用于之后组合的会话，auto-router 与输入框开关实时读取。其他预设保持原有行为。