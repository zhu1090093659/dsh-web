# Agent Note: 梁神模式自动开启官方智能体团队协作

Status: implemented

## Problem

梁神会话运行时宿主已经提供官方 Agent Teams 工具与会话投影，但这个模式本身从不选择 Team 模式：切换到梁神后协作开关仍显示关闭，而且即使在模型菜单里手动开启 Team 模式，fail-closed 的提示词过滤器也会丢掉官方 `team:policy` 段。该模式既没有启动官方协作面，也没有把它的说明带给模型。

## Decision

切换到 `liangshen` 预设时，插件经宿主官方 `agentTeams` 服务为根会话开启 Agent Teams 协作。宿主半区监听 `agent-preset/selected` 与 `agent/created`：由 `liangshen` 组合且没有记录过 `team/mode` 选择的根会话在第一轮之前写入开启；从其他预设切换到梁神模式时，即使之前记录过关闭，也再次开启。

空白会话切走梁神模式时，只有最新的 `team/mode` 事件仍是本插件追加的那一条时才还原为关闭；用户之后的切换，以及恢复会话中已记录的关闭，都保持不动。部署没有 `agentTeams` 服务时跳过这个开关。

`minimal-prompt` 把官方 `team:policy` 段保留在 fail-closed 白名单中并放行空文本：开启 Team 模式时官方协作指引抵达模型，之后关闭时经正常准入撤回。团队任务工具仍留在 `pagedToolPatterns` 的 `team` 分页命名空间里，目录给出命名空间摘要，`tool_activate` 负责加载。

包 README 说明面向用户的契约与验证方式。[Agent Teams 委派](2026-12-19-agents-team-delegation.zh.md) 负责名册与委派契约，[梁神工具轮次](2026-12-17-liangshen-tool-rounds.zh.md) 负责分页的依据。

## Alternatives considered

打开宿主的 `defaultEnabled` Team 配置会把整个部署的所有预设都开启协作，而不只是梁神会话。只保留 `team:policy` 而把 Team 模式交给用户，每个新的梁神会话仍然要手动拨开。用户离开梁神时无条件关闭会覆盖用户在自动开启之后自己做的切换；通过追加事件的序号记录归属，才能只撤销本插件写入的那个选择。让 `team_*` 在 Team 模式开启时常驻会改变出厂分页面与它的 token 预算；把它们留在 `team` 分页命名空间里只多一步激活，并保持该模式既有的目录契约。

## Consequences

梁神根会话在第一轮之前就把官方协作行显示为开启。恢复的会话若已记录关闭则继续保持关闭。空白会话切走时，如果 Team 模式由插件开启且用户没有改动，就还原为关闭。开启 Team 模式时官方 `team:policy` 文本随梁神提示词一同送达，系统提示词因此多出这段有界内容。没有官方 Team 服务的部署保持原样。

## Testing

`packages/dsh-liangshen/tests/team-mode.test.ts` 覆盖预设选择、agent 创建、恢复会话中已记录的关闭、切走时还原、手动切换、服务缺失、子代理、过期切换、插件关闭与激活时发现既有会话；`tests/minimal-prompt.test.ts` 覆盖保留与撤回 `team:policy`。包测试、类型检查与 lint 通过，改动过的测试文件没有新增 test-standards 违规。
