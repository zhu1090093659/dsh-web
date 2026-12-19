# Agent Note: 远端宿主回合桥与输入框排队/插话

Status: implemented

## Problem

远程回合此前会在 SSH 主机上启动一个新的 `dsh --profile headless --json` 进程。该回合流式执行期间，远程输入框因流式状态被禁用，操作者无法输入、排队后续消息或对运行中的回合插话。同时该回合运行在拥有会话的 DSH 宿主进程之外，因此在远端机器上打开该宿主自己的界面时，会话显示为已停止，而本机远程视图仍显示为运行中。

## Decision

`dsh-ssh` 宿主半区在 POSIX 系统上于 `$DSH_HOME/dsh-ssh-host-turn.sock` 启动一个 0600 权限的 Unix 套接字。它接收 NDJSON 的 `prompt`、`cancel` 与 `update-queue` 请求，并交给拥有该会话的 DSH 宿主的 `sessionController`，因此提示、排队、插话、取消以及权限/模型选择都在拥有该会话的进程内执行。服务端订阅 `session/event`，并通过同一连接回传助手增量、工具生命周期与 `turn/end` 完成帧。远端索引探测报告 `hostTurnAvailable`；设备快照声明可用时，Mac Host 优先用该套接字桥执行普通回合，套接字不可用时回退到 `sdk-preset` 回合运行时（见 [远程预设回合回退](../bug-fix/2026-12-19-remote-preset-turn-fallback.zh.md)）。插话依赖该宿主桥；运行中会话的取消在宿主桥可用时走宿主桥，在 `sdk-preset` 回退路径上走显式的远端 detached 回合取消（见 [远程回合生命周期与传输解耦](../bug-fix/2026-12-19-ssh-remote-turn-transport-decoupling.zh.md)）。

远程输入框在回合运行期间保持可编辑。普通 Enter 与主按钮把草稿加入本地队列；Cmd/Ctrl+Enter 通过宿主桥发送立即插话请求。队列浮层列出待发消息并提供立即发送与移除操作，队列中的消息会在当前回合与已入队后续消息结束后自动派发。通过宿主桥创建的新会话在 `workspaceRegistry` 暴露路径时挂到匹配的工作区。

## Alternatives considered

只保留 headless 回合并仅解除输入框禁用仍无法提供原生插话，而且拥有会话的 DSH 宿主会继续把外部回合当作被中断或已停止的会话。

经 SSH 连接远端 DSH Web 的 HTTP/WebSocket 端点需要发现进程启动令牌与正在运行的 web 宿主，而桌面宿主或不同配置的宿主不能可靠提供这些条件。

基于内部 Agent API 编写长期存活的自定义 headless 运行器仍然是拥有会话宿主之外的第二个进程，其界面状态仍会不一致，还会重复上游 agent-loop 的行为。

只渲染远端宿主原生队列会缺少乐观排队回显，也没有宿主机未运行时的回退；本地 FIFO 让两种传输共用同一套输入框行为，并在可用时仍把每个回合交给拥有会话的宿主。

## Consequences

宿主桥仅作为同一系统可访问、权限 0600 的本地 Unix 套接字存在，不绑定网络端口；Windows 宿主跳过套接字并使用 `sdk-preset` 回退。仍运行旧版插件的远端主机不会声明该桥，因而回退到 headless 回合。关闭插件或卸载插件会关闭并移除该套接字。单测覆盖套接字服务协议、探测能力、manager 的桥选择与回退，以及输入框排队、插话和自动派发。
