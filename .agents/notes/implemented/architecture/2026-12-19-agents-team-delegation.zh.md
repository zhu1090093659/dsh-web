# Agent Note: 小队成员与 CLI Harness 的团队委派

Status: implemented

## Problem

部署自带的原生 Agent Teams 运行期给每个根会话提供共享任务板与标准的子代理、消息和等待工具，但 `dsh-agents` 的定义此前只对由本 Host 以整队 Lead 身份启动的会话可见。在普通根会话里打开 Team 模式，主 Agent 拿不到小队成员与 Harness 配置的名册。原生 `subagent` 工具也只在部署配置了预设与模型选择时才暴露 `agent_preset`、`provider`、`model` 与 `reasoning_effort`；base bundle 一个都不暴露，因此成员的预设与钉住无法兑现，模型还得把完整简报抄进提示词。Harness 配置此前只以各自独立的 `subagent_<id>` 工具存在，没有成员简报，也没有统一目标。面向用户的契约见 [dsh-agents README](../../../../packages/dsh-agents/README.zh.md)。

## Decision

`dsh-agents` 增加一个面向模型的工具 `agents_delegate`，并把 `team:squad` 提示词上下文扩展到每个存活的、已启用 Team 的根会话。官方 Agent Teams 运行期仍拥有 Team 模式、任务板、团队策略与成员归属；本包只增加目标解析、名册渲染与启动调用。

- `team:squad` 对 `agentTeams.isEnabled(agent)` 为真的存活根会话渲染；以整队 Lead 启动的会话保留其运行与目标名册，子会话或未开 Team 的会话得到空文本。文本在装配时刻读取账本与 Harness 配置。
- 通用名册列出每个小队及其成员、每个未绑定成员的已启用 Harness 配置，带精确 target 字符串、运行时钉住与 160 字符的一行简报摘要。小队 Lead 名册为原生兜底保留完整简报。
- `agents_delegate({ target, prompt, name?, description? })` 解析一个目标、启动后端，并返回原生委派的激活形状 `{ kind: 'activation', name }`。目标解析接受唯一成员名或 id、限定形式的 `<小队> / <成员>` 句柄（重名时用 id）、`harness:<id>` 或唯一 Harness 配置名；未知或歧义目标拒绝。
- DSH 成员经部署的 `spawn` 提供方启动：`agentPreset` 向宿主预设注册表解析，`agentOptions` 由成员模型钉住与思考档位映射，带宿主 `maxDepth`，label 默认取成员名（`description` 可覆盖），提示词把成员简报原文与任务以空行拼接。它是一个新的可续跑 teammate，因此 `list_agents`、`send_message` 与 Team 任务归属都能用返回的名字。
- Harness 成员或独立 Harness 配置先校验已启用且适配器已安装，再经现有 Harness 提供方启动，并保留相同的工具上下文标记（`parentSessionId`、`callId`、激活标记），因此实时进度仍能挂上。它仍是外部一次性运行，不在 `list_agents`、消息与 Team 任务归属之内。
- `agents_delegate` 不施加权限钉住；teammate 继承父会话权限，与原生面一致。成员声明的权限仍只约束独立成员运行。
- 该工具与其它小队工具一样全局注册，在 Team 模式之外也可作为普通委派使用；只有名册上下文受 Team 模式门控。

[CLI Harness 子插件家族](2026-12-19-agents-cli-harness-subplugins.zh.md) 仍拥有 Harness 配置、提供方与实时会话；[成员简报记录](../../../../packages/dsh-agents/docs/member-prompt.md) 仍拥有成员运行的简报段。

## Context and tool budget

- 通用名册为每段简报只带有界摘要，因为 `agents_delegate` 在启动成员时会从账本读取完整简报。完整简报只留在小队 Lead 名册，因为原生 `subagent` 兜底没有能读账本的接缝。
- 一个固定工具服务全部成员与 Harness 目标，因此增加 agent 不会撑大工具目录；按配置的 Harness 工具保留供直接调用。
- 名册沿用既有的 `team:squad` context（不是 section），因此登记 `complete` 段的成员预设丢不掉它，未开 Team 的会话也收不到文本。

## Alternatives considered

- **依赖原生 `subagent` 工具与 `agent_preset`、模型参数。** base bundle 的 `tool-subagent` 行既没有配置 `allowedAgentPresets` 也没有配置 `modelSelection`，这些参数不会提供给模型；即使部署启用了它们，模型仍要抄写简报与每项钉住，而且缺参数时无法可靠报告。否决。
- **为每个小队成员或每个小队注册一个模型工具。** 每加一个成员都会在每个请求里撑大工具目录与 schema，重名成员还会冲突。单个按 target 的工具只花一份 schema；Harness 配置保留各自现有的工具。否决。
- **在 `dsh-agents` 里重写 Team 服务、任务板或成员名册。** 官方运行期拥有 Team 模式、成员归属、任务归属与任务板；此前 fork 的运行期正是因此删除。再加一块任务板会分裂权威。否决。
- **让 Harness 配置成为可续跑的 Team 成员。** 原生 `SubagentProvider` 要求可续跑子会话拥有本地 Agent 会话；外部 CLI 运行按契约就是一次性的。本地代理会话还会多花一轮模型来转述 CLI。否决。
- **自动为每个根会话打开 Team 模式。** 那会在用户没要求时改掉会话模式；只有整队 Lead 保留既有的自动开关。否决。

## Consequences

- 打开 Team 模式后，主 Agent 看得到每个可调用的小队成员与 Harness 配置，并用一个工具启动任意一个。DSH 成员成为真正的可续跑 Team 成员；Harness 目标返回结果，但仍在 `list_agents`、消息与 Team 任务归属之外。
- 没有在 `tool-subagent` 配置预设或模型选择的 base 部署，现在也能按成员预设、模型钉住与简报由 Host 施加来委派小队成员。
- DSH 委派依赖名为 `spawn` 的进程内提供方；部署改名或省略它时，在任何子会话启动之前以 `session-create-failed` 拒绝。
- 每个启用 Team 的根会话要付出一段有界名册上下文；完整简报只在 `agents_delegate` 启动成员时读取。从不调用该工具的模型只看得到摘要，名册会写明这一点。
- 启动的 teammate 继承父会话权限；不会施加权限钉住。
- Harness 进度保留现有工具上下文标记，因此委派之后实时工具卡片与会话面板活动仍能挂上。

## Testing

- `packages/dsh-agents/tests/team-delegate.spec.ts` 覆盖目标解析、歧义、简报摘要、通用名册、本地与 Harness 启动、能力与钉住拒绝，以及提示词上限。
- `packages/dsh-agents/tests/agent-tools.spec.ts` 覆盖第十一个工具的输出形状与无调用 agent 拒绝；`tests/apply-inject.spec.ts` 覆盖根会话、子会话与未开 Team 的门控；`tests/harness-member.spec.ts` 覆盖绑定与独立 Harness 的服务名册；`tests/tool-gate.spec.ts` 覆盖注册撤销。
- 命令：`pnpm --filter ./packages/dsh-agents typecheck` 与 `pnpm --filter ./packages/dsh-agents test`。
