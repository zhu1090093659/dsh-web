# Agent Note: 远程会话通过本机 live 镜像使用原生 DSH 对话界面

Status: implemented

## Problem

此前点击侧边栏里的远程会话会挂载自绘的 `RemoteSessionView`，它手工重建了对话框架、会话面板与消息行，始终无法与远端主机上的原生 DSH 界面一致：会话面板缺少内置的「子智能体」与「后台任务」分区，子智能体线程无法打开，为子智能体消息新增的触发通知行也与原生对话明显不同。

## Decision

`packages/dsh-ssh/src/remote-projects/mirror.ts`（`RemoteSessionMirror`）通过官方 `sessionData.create(header, { seed })` 与 `sessions.prepare/enter/announce` 服务，把远端会话的耐久日志镜像成本机 DSH Host 里的 live Session。父会话日志经既有远端 worker / 一次性脚本以原始模式读取（`raw: true` 返回物理头与原始事件行；`afterSeq` 只返回更新行），再依据 `subagent/catalog` 递归镜像子智能体会话（上限 64 个会话、深度 4）。初始读取与增量轮询都把 `ignorable === true` 插件记录记入 `skippedSeqs` 跳过；`parseMirrorEvents` 经 `decodeMirrorSeqRanges` 展开 JSONL 落盘的 `sourceEventSeqs` 区间对（`[start, end]`），与官方 `decodeSeqRanges` 语义对齐。`mapSurfaceOptions` 通过 `localSeqByRemote` 换算 `surfaceOp.replace` 的 `startSeq`/`endSeq` 与去重后的 `sourceEventSeqs`，对被跳过未镜像的源引用略去而不抛错。事件先预构造为 tuple 数组，用官方批量 `session.append(tuples)` 提交成功后才一次性更新 `remoteEventCount`、`skippedSeqs`、`localSeqByRemote`（按实际返回的 committed seq 建映射）、`segments` 与 `fileVersion`（失败时游标不推进，下次轮询重试）。新建本地壳用 `sessionData.create(localHeader, { seed: [] })` 配合 `sessions.prepare(data, { mode: 'create' })`（仅重新附着已持久化 registry 记录时才用 `open` + `{ mode: 'restore' }`）。既有会话 `openMirror` 的本地 id 默认取 `<remoteId>-<sha256(alias).slice(0, 8)>`，使不同设备上相同远端 id 不撞号；而 `createMirror` 新建壳保持 `localId === remoteId`，首条 prompt 的 `freshSession` 仍以同 id 在远端建会话。`$DSH_HOME/dsh-ssh-mirrors.json`（0600）登记镜像 id 与计数：`findRegistryByRemote` 把历史持久化的 `(alias, remoteId)` 记录解析回原 localId，既有镜像无需迁移即可重连，映射经 `mirrorTargets` / `localIdForRemote` 下发客户端。`skippedBefore` 对有序 `skippedSeqs` 做二分查找。`session-parser.ts` 的 `readContextInfo` 仅对非空字符串输出 `form`/`name`/`summary`/`changes[].action`/`stopReason`/`provider`（`nonEmptyString`，不 trim），`senderName`/`senderSessionId` 分别取 `senderName`/`label` 与 `senderSessionId`/`senderId` 中首个非空串（`senderName` 为空串不再短路跳过 `label`）。`mirror-official-invariants-pbt.spec.ts` 用真实官方 Session 类验证这些不变量（区间编码 `sourceEventSeqs`、ignorable 交错、跨设备同 remoteId、失败恢复及官方 `decodeSeqRanges` 差分），并与 `remote-session-mirror.spec.ts` 一同通过。

客户端通过官方 `uiWorkspace.openSession(id)` 打开镜像会话，对话、会话面板（环境、子智能体、后台任务、用量）与子智能体线程切换全部由原生界面渲染。镜像会话行在官方侧边栏中隐藏，统一工作区列表仍保留远程行。新建远程会话先在本地 Host 创建空的镜像壳，第一条 prompt 在远端以同一 id 创建会话（宿主桥与 headless 路径的 `freshSession`）。原生输入框针对镜像 session id 的 prompt、取消与子智能体 prompt 在 `remote.session` / `remote.subagents` 被拦截并转给 dsh-ssh Host 镜像路由；requestId 随远端 prompt 传递，并在无 rpcId 的回退 headless 日志中补写为耐久消息 `rpcId`，使乐观回显能对账。镜像还会发送 `api-session/status`，让原生停止按钮跟随远端回合运行状态。旧自绘视图只在 Host 缺少镜像路由、携带图片的 prompt 以及右侧边栏「侧边对话」中作为回退保留；此前的触发通知行投影仍是回退渲染路径。

远程会话同时共享本机会话的操作面。侧栏远程行提供与本地一致的 hover 菜单按钮与归档/置顶快捷按钮、右键与键盘菜单手势、标题双击重命名、未读与置顶标识，以及主视图镜像选中高亮（由 `retainedBy.mainView > 0` 且无活动自定义面板推导的 `activeMirrorKey`）。菜单使用独立的 contextMenu target 家族 `'sshRemoteSession'` 在官方 `ctx.contextMenus` 共享弹层中展示 6 项操作（与 `registerSessionMenus` 相同的顺序、图标 key、`commandId` 快捷键角标、分隔线与 `afterContent` 归档位置）。所有动作都针对远端 `(alias, sessionId)` 经 `POST /api/dsh-ssh/projects/session-action` 与 `manager.mutateRemoteSession` 下发，经 `$DSH_HOME/dsh-ssh-host-turn.sock` 上的 `session-action` / `list-reading` 操作码调用远端宿主自己的 `sessionController.rename/fork`（省略 `origin` 的普通分叉）、`workspaceController`/`workspaceRegistry` 与 `sessionStatus.mark`。打开镜像会话时，`mirror-session-actions.ts` 只对镜像 session id 拦截 `remote.session.rename/fork`、`ctx.workspaces` 的置顶/归档/取消归档/取消置顶与 `remote.sessionStatus.mark`，使本机官方快捷键（`session.rename`、`session.toggleRead`、`session.fork`、`session.archive`）及原生确认框/提示作用于远端会话；非镜像 id 直接放行原方法。菜单分叉传 `allowMigration: false` 且不跳走，由 `controller.renameRemoteSession` 在远端子会话上按同一 `increasedForkTitle` 规则递增标题；镜像子分叉（`mirrorChild`）的标题递增交由外层官方 `ClientSessions.fork` 完成（它调用已拦截的 rename 落到刚创建的子镜像对应的远端分叉上）。动作后的后台收敛统一用非强制（`force: false`）增量 `syncDevice`，避免与前端收敛刷新叠加多轮全量扫描。远端阅读状态在 HTTP `/projects/sync` 与动作路由拉取（不进入 `manager.syncDevice` 核心路径），合入 `device.reading` 后以不覆盖本地更新 `completedTurn` 的规则写入本机 `uiSession.sessionStatus.reading`，使本机自动阅读确认同样回写远端宿主。

## Alternatives considered

直接在远程视图里挂载官方对话组件被否决：官方 session 作用域槽位要求一个属于本机 Session Controller 的 `SessionReference`，且浏览器 bundle 纯度门禁止值导入 chat/sidebar 包。

嵌入远端 DSH 原生 Web UI 被否决：本场景的远端是桌面宿主持有，没有 HTTP 端点；Web 服务器用 CSP `frame-ancestors 'none'` 禁止嵌入，官方 Web UI 也没有按会话直达的 URL；认证还需要远端所有者登录凭据。

把远端会话 id 交给官方 `target: 'session'` 菜单或让官方动作直接作用于本机镜像 id 被否决：官方菜单与快捷键会置顶、重命名、分叉、归档或标记已读/未读那个隐藏的本机镜像会话（或本机 `workspace.json` 集合），而不是远端设备上的会话。拦截 `ctx.remote.workspace` 同样被否决：`ClientWorkspaceModel` 会把返回的 `archivedSessionIds`/`pinnedSessionIds` 数组写入本机 workspace 状态；改为在 `ctx.workspaces` 方法层拦截并以非 `undefined` 哨兵值 resolve 后，本机 workspace 存储保持不变。桥可达但业务拒绝时仍离线改写 `workspace.json` 置顶/归档也被否决（存活远端宿主把 registry 状态保存在内存中）；0600 原子 `workspace.json` 回退只在桥套接字本身不可达（`ssh/host-turn-unavailable`）时执行。

## Consequences

远程会话现在通过与本机会话相同的原生对话与会话面板渲染，包含子智能体、后台任务分区以及子会话线程。本机 Host 以远端 id 与 cwd 保存镜像会话；它们在侧边栏隐藏，但会留在本地会话存储中，直到清理；镜像状态只通过登记文件维持。实时镜像每 2 秒轮询；镜像输入暂不支持图片，没有宿主桥时也不支持远端子会话续聊。测试覆盖宿主镜像投影/追加/重启复用、原始镜像读取、客户端原生打开与 prompt 拦截、宿主桥 fresh 与 subagent 操作，以及会话操作在真实 unix socket 桥与 `node -` 脚本上的端到端行为（rename/fork/pin/archive/reading 操作码、离线 `workspace.json` 回退边界、路由状态码与镜像同步、镜像 id 服务拦截与本机放行、侧栏菜单/行组件/弹窗一致性）；镜像序列也已用真实远端 mac 会话日志和真实本机 DSH 会话服务跑通。

模型选择器或 `@` 唤醒启动的 CLI Harness 会话复用这一「本机 live Session」模式承载外部 CLI 进程（由 `agent/assistant-stream` 流式帧与仅追加的事件驱动，而不是轮询远端日志），详见[从模型选择器以原生会话启动小队、成员与 CLI Harness](../feature/2026-12-20-agents-native-model-selector.zh.md)。
