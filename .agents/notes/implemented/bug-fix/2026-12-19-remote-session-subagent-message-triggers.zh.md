# Agent Note: 远程会话把子智能体消息投影为触发通知行

Status: implemented

## Problem

远程 SSH 会话经 `session-parser.ts` 与内嵌的 `remote-scripts.ts` 脚本投影远端会话日志，此前所有非人类来源的 `user/message` 都被投影为 `context` 项。远端 Agent 收到的子智能体消息——`agent-message` 转发、`subagent-settled` 结算通知，以及 `team-message` 或后台 `tool-jobs` 触发消息——因此都折叠成通用的「上下文注入」行：预览只显示原始来源名 `agent-message` 或单行结算摘要，子智能体的结束原因与发送方会话/名称被丢弃，右侧边栏的「线索收集」也把这些通知统计为注入的上下文。一个含 20 条子智能体通知的真实远程会话里，用户看不到任何带标题的子智能体消息行。

## Decision

会话解析与投影——`packages/dsh-ssh/src/remote-projects/session-parser.ts`（唯一事实源，构建期转译内嵌进 `remote-scripts.ts` 远端脚本；见 [SSH 远端解析器单一事实源](../architecture/2026-12-21-ssh-remote-parser-single-source.zh.md)）——把本机对话客户端识别的触发来源类型（`agent-message`、`team-message`、`subagent-settled`、`goal`、`schedule`、`webhook`、`tool-jobs`、`cordis-host-runner`）归类为新的 `trigger` 项，并在 `context` 元数据里保留来源字段（`senderSessionId` 取自 `senderSessionId` 与 `senderId` 中首个非空字符串，`senderName` 取自 `senderName` 与 `label` 中首个非空字符串——`senderName` 为空串时回退 `label` 而不再短路——以及非空的 `stopReason`、`provider`、`form`、`name`、`summary` 与非空 `changes[].action`；`session-parser.ts` 的 `nonEmptyString` 对宿主与远端（同一份代码）统一采用这套不 trim 的规则，`model` 无值时省略而不是序列化为 null，并由 `remote-scripts-hardening-pbt.spec.ts` 与 `session-parser-context-pbt.spec.ts` 的差分测试钉住）。其余非人类来源仍归为 `context`。

`RemoteSessionView.tsx` 用与本机 `TurnTriggerNodeView` 相同的图标和本地化标题渲染 `trigger` 项，包括 `subagent-settled` 按结束原因切换的标题（`completed`、`aborted`、`error`、`max-tokens`、`refusal`、未知或缺失）以及 GitHub 与普通 webhook 的区分；单行摘要作为预览，完整的耐久正文放在可展开的正文里。触发项不再进入右侧边栏「线索收集」，因为该列表只列 `context` 项。本次只扩展了 [远程会话本机风格界面](../feature/2026-12-18-remote-session-native-parity-ui.zh.md) 记录的行类型清单，该记录仍是整体远程对话界面的归属文档。

## Alternatives considered

保留所有非人类消息为 `context` 并只在 `ContextRow` 内按来源特殊处理标题被否决：右侧边栏仍会把子智能体通知当成线索，而且项类型无法表达本机的触发语义。

把触发行默认展开被否决：本机客户端默认折叠并显示标题与摘要预览，展开每一条很长的子智能体收尾消息会淹没时间线。

## Consequences

远程会话现在把子智能体、团队与后台任务通知显示为带标题的触发行，折叠时显示摘要预览，展开后显示完整正文，措辞与本机对话一致；`agent-message`、`subagent-settled`、`tool-jobs` 以及后续的 `team-message` 通知不再显示为通用上下文注入。该改动新增一项类型；已经返回 `context` 的旧投影在下一次读取重投影前仍按旧方式渲染。测试覆盖宿主与内嵌投影的元数据，以及远程界面的标题与展开。
