# Agent Note: 远程会话通过本机 live 镜像使用原生 DSH 对话界面

Status: implemented

## Problem

此前点击侧边栏里的远程会话会挂载自绘的 `RemoteSessionView`，它手工重建了对话框架、会话面板与消息行，始终无法与远端主机上的原生 DSH 界面一致：会话面板缺少内置的「子智能体」与「后台任务」分区，子智能体线程无法打开，为子智能体消息新增的触发通知行也与原生对话明显不同。

## Decision

`packages/dsh-ssh/src/remote-projects/mirror.ts`（`RemoteSessionMirror`）通过官方 `sessionData.create(header, { seed })` 与 `sessions.prepare/enter/announce` 服务，把远端会话的耐久日志镜像成本机 DSH Host 里的 live Session。父会话日志经既有远端 worker / 一次性脚本以原始模式读取（`raw: true` 返回物理头与原始事件行；`afterSeq` 只返回更新行），再依据 `subagent/catalog` 递归镜像子智能体会话（上限 64 个会话、深度 4）。初始种子保留远端事件 seq；轮询追加的实时事件通过记录的 `segments` / `skippedSeqs` 换算引用，使跳过可忽略插件记录时 surface 替换与 `sourceEventSeqs` 仍然有效。`$DSH_HOME/dsh-ssh-mirrors.json`（0600）登记镜像 id 与计数，Host 重启后重新打开会复用已持久化的本机会话而不再重复创建。

客户端通过官方 `uiWorkspace.openSession(id)` 打开镜像会话，对话、会话面板（环境、子智能体、后台任务、用量）与子智能体线程切换全部由原生界面渲染。镜像会话行在官方侧边栏中隐藏，统一工作区列表仍保留远程行。新建远程会话先在本地 Host 创建空的镜像壳，第一条 prompt 在远端以同一 id 创建会话（宿主桥与 headless 路径的 `freshSession`）。原生输入框针对镜像 session id 的 prompt、取消与子智能体 prompt 在 `remote.session` / `remote.subagents` 被拦截并转给 dsh-ssh Host 镜像路由；requestId 随远端 prompt 传递，并在无 rpcId 的回退 headless 日志中补写为耐久消息 `rpcId`，使乐观回显能对账。镜像还会发送 `api-session/status`，让原生停止按钮跟随远端回合运行状态。旧自绘视图只在 Host 缺少镜像路由、携带图片的 prompt 以及右侧边栏「侧边对话」中作为回退保留；此前的触发通知行投影仍是回退渲染路径。

## Alternatives considered

直接在远程视图里挂载官方对话组件被否决：官方 session 作用域槽位要求一个属于本机 Session Controller 的 `SessionReference`，且浏览器 bundle 纯度门禁止值导入 chat/sidebar 包。

嵌入远端 DSH 原生 Web UI 被否决：本场景的远端是桌面宿主持有，没有 HTTP 端点；Web 服务器用 CSP `frame-ancestors 'none'` 禁止嵌入，官方 Web UI 也没有按会话直达的 URL；认证还需要远端所有者登录凭据。

## Consequences

远程会话现在通过与本机会话相同的原生对话与会话面板渲染，包含子智能体、后台任务分区以及子会话线程。本机 Host 以远端 id 与 cwd 保存镜像会话；它们在侧边栏隐藏，但会留在本地会话存储中，直到清理；镜像状态只通过登记文件维持。实时镜像每 2 秒轮询；镜像输入暂不支持图片，没有宿主桥时也不支持远端子会话续聊。测试覆盖宿主镜像投影/追加/重启复用、原始镜像读取、客户端原生打开与 prompt 拦截，以及宿主桥 fresh 与 subagent 操作；镜像序列也已用真实远端 mac 会话日志和真实本机 DSH 会话服务跑通。

模型选择器或 `@` 唤醒启动的 CLI Harness 会话复用这一「本机 live Session」模式承载外部 CLI 进程（由 `agent/assistant-stream` 流式帧与仅追加的事件驱动，而不是轮询远端日志），详见[从模型选择器以原生会话启动小队、成员与 CLI Harness](../feature/2026-12-20-agents-native-model-selector.zh.md)。
