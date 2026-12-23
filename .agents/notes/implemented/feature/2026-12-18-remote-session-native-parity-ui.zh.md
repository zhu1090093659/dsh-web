# Agent Note: 远程会话本机对齐界面

Status: implemented

## Problem

远程 SSH 会话使用独立的时间线视图，和本机 DSH 对话渐行渐远：乐观发送的提示在耐久 user/message 到达后仍重复显示，过程分组与页脚不符本机回合结构，头部缺少会话面板和右侧栏入口。用户在远程会话里失去了环境/用量信息面以及右侧栏（文件、侧边对话、Git、线索、任务）能力。

## Decision

在 `session-parser.ts` 中统一投影更完整的会话事实（内嵌远端脚本由该文件构建期转译生成、共用同一份解析代码，见 [SSH 远端解析器单一事实源](../architecture/2026-12-21-ssh-remote-parser-single-source.zh.md)）：回合起止与结束原因/错误、`todo/write` 快照、完整 token 用量分组、工具调用开始时间与完成状态、嵌套 `tool/ptc-dispatch` 子调用、重试生命周期、斜杠指令生命周期、上下文来源类型以及回合失败/最大 token 条目。分页与增量帧携带 `turns`、`todos`、`contextWindow`；即使没有新的对话条目，turns/todos 变化也会触发增量帧。

远程会话视图对齐本机对话外观：头部包含标题/设备标签、会话面板开关（环境、变更文件、用量、活动）、刷新/终端按钮与右侧栏开关；按轮折叠的过程块显示时长/状态与活动摘要，展开后保留步骤/工具/工具输入详情；每轮一个汇总页脚，提供复制、用量明细与时间；上下文/压缩/重试/指令/回合失败行；Markdown 行内代码文件提及与工具文件链接打开右侧栏。实时回合中，一旦收到匹配的耐久 `user/message`，乐观用户回显立即隐藏。

远程右侧栏提供本机风格引导页与由远程数据驱动的页签：文件（经 `/ls` 的 SFTP 目录列表，经 `GET/POST /api/dsh-ssh/projects/file` 预览/保存）、侧边对话（宿主桥 `fork-side` 通过远端 `sessionController` fork `origin: 'side'` 会话，在面板内用子控制器渲染；控制器有 `forkSession` 时以 `latest-started` cut、`origin: 'side'`/`parentSession` meta 与 inbox/todo/plan/goal 清理 hooks 走 `forkSession`，旧版控制器回退带 `origin: 'side'` 的 `fork`，见 [DSH 0.3.0-rc.4 与 0.4.0-alpha.1 双代兼容](../bug-fix/2026-12-23-dsh-0.4-alpha.1-compat.zh.md)）、Git（只读 `GET /api/dsh-ssh/projects/git` 状态/差异）、线索（上下文注入与引用文件）、任务（投影的 `todo/write` 列表）与更多（终端、刷新、SSH 管理）。文件读写以 `realpath` 校验目标并拒绝会话工作目录之外的路径，文本上限 1 MB。

## Alternatives considered

直接复用本机右侧栏或对话视图需要绑定本机 Session 的 `SessionReference`，且需修改 DSH 源码；本仓库禁止修改 DSH checkout，浏览器 bundle 纯度门也禁止值导入 chat/sidebar 包。

只读占位右侧栏不能还原功能；远程文件、Git、待办与线索都可经既有 SSH exec/SFTP 路径实现，且不改变宿主信任边界。

把本机侧边栏页签指向本机镜像路径会操作错误的文件系统；每个操作都必须在远端设备解析路径。

## Consequences

远端主机需要部署更新后的插件并重启其 DSH 宿主，新文件/Git/侧边路由与完整投影才会生效；旧版宿主仍可渲染，客户端会在用户消息边界对缺少 turn 的条目分组，并对缺失能力显示路由错误。所有新路由共用既有 connection/回环围栏。文件写入限制在会话工作目录内。

单测覆盖解析投影、对本地临时仓库执行路由脚本、宿主桥 side fork、界面去重与头部/右侧栏流程；实机 GUI 检查确认了远程头部、会话面板、右侧栏引导页、文件树与输入框统计。

现在打开已有远程会话或新建远程会话都优先走 [远程会话本机镜像](../architecture/2026-12-19-remote-session-native-mirror.zh.md) 的原生路径；本记录描述的自绘视图保留为回退路径与侧边对话界面。
