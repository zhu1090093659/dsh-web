# Agent Note: 远端看板 reset 装进单帧预算

Status: implemented

## Problem

手机配对后能打开会话，但任务页只能看到 `board-unavailable`。宿主真实账本为 13.7 MB，远程适配层又在 `snapshot.tasks` 与顶层 `tasks` 重复发送全部任务，且每行都带着 GitHub 缓存的 issue 正文。reset 无法装进 10 MiB 协议帧，客户端自然拿不到可渲染的卡片。

## Decision

`dsh-task-board-remote` 序列化有界的任务视图。每个集成值浅拷贝后去掉自己的 `remoteBody` 属性，标题、提示词、小队载荷、执行记录和其他字段保持原样。宿主对象与浏览器快照不被修改。reset 只发送一份行：声明 `delta.v1` 的连接读 `tasks`，未声明的旧连接读 `snapshot.tasks`。增量比较与 `board.apply` 回包也使用同一份投影行。

当前账本的 delta reset 为 9,868,723 字节，旧客户端 reset 为 9,903,214 字节（`board.apply` 为 9,903,188 字节），均低于 `MAX_FRAME_BYTES`。投影后如果仍超限，继续如实返回 `board-unavailable`；本次不新增分页或压缩能力。

## Alternatives considered

修改宿主看板核心的投影会删掉浏览器源面板需要的内容，因此只在远程适配层去掉缓存正文。新增分页方法可支持更大的看板，但会扩展协议并同时改两端客户端；本次先消除冗余字节，不改变能力名或 minor。提高帧上限或只给这一种应答加压缩也属于更大的协议变更，未采用。

## Consequences

旧客户端 reset 不再在 snapshot 旁重复任务数组；Android 与 iOS 原本就支持从 `snapshot.tasks` 回退到 `tasks`。未声明 `delta.v1` 的客户端只拿 snapshot，声明能力的客户端只拿 `tasks`。当前运行中的宿主必须重载重新构建的插件，手机才会得到修复。投影后仍超过硬上限的看板继续无法加载，并保留已文档化的拒绝码。
