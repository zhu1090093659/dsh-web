# AGENTS.md — dsh-ssh

dsh Web GUI 的远程 SSH 运维插件：Host 进程内的持久 ssh2 连接池 + Web GUI 主机
管理面板 / Web 终端 / 文件传输 / 端口转发 / 集群执行，外加 Agent 工具。

## 安全模型（本包最重的纪律）

- 主机配置存 `~/.dsh/dsh-ssh.json`（目录 0700、文件 0600，原子写入）；密码、
  passphrase 密钥口令与导入的私钥正文默认只以系统钥匙串主密钥派生的 AES-256-GCM
  密文落盘。旧明文在首次涉及凭据的读取时原子迁移；公开元数据读取不得打开
  钥匙串、解密或迁移。迁移、解密或钥匙串不可用时，凭据操作必须失败，不得
  生成替代主密钥、覆盖原文件或回退明文。默认 Linux 凭据路径强制 Secret Service，
  别把该路径或任何明文凭据暴露给模型或日志。
- 默认凭据路径只使用系统钥匙串，失败时绝不自动改用文件。仅当环境变量
  `DSH_SSH_MASTER_KEY_FALLBACK` 精确等于 `file` 时，主密钥才存入
  `$DSH_HOME/dsh-ssh.master-key`：目录 0700、文件 0600，经临时文件原子 rename 写入。
  文件内容必须是规范 base64 编码的 32 字节密钥；坏内容与 IO 错误必须报告文件后端错误，
  不得包装成系统钥匙串错误。切换后端不迁移、不改写既有密文，旧凭据需重新录入；
  该模式只依赖文件系统权限保护根密钥，必须保护宿主上的 DSH_HOME 与同用户访问边界。
- 连接池空闲 30 分钟自动断开、断线自动重连（最多 3 次）——重连可能**重放非幂等
  命令**，长命令注意副作用（README「已知限制」）。
- 主机地址禁止以 `-` 开头（含 trim 后前导，`create` 与 `update` 同拒），防止经
  ProxyCommand `%h` 展开注入命令行选项；ProxyJump 地址跳端口仅接受纯十进制
  `1..65535`（拒绝 `2e1`/`0x16` 词法）；内联导入私钥 trim 后必须以
  `-----BEGIN ... PRIVATE KEY-----` 头起始。
- exec / cluster 输出**不脱敏**，如 `env` 可能把远端环境密钥带回对话记录；agent 工具 `ssh_exec` /
  `ssh_cluster` 超过内联预算（默认 64 KiB/流）时尾保留截断并写宿主本机 overflow 文件回传 `overflowPath`
  （跨插件 `dshSsh.exec` 仍原样返回引擎捕获范围，`execStream` 仅在传 `overflow` 选项时落 spill，溢出文件 0600、
  私有目录 0700、按 toolCallId 保留最新 3 组并在销毁/退出清理）；传输 / 执行消耗**真实远程资源**，Agent 使用前先确认。
- `ssh_upload` / `ssh_download` 以宿主进程权限直接读写本机任意路径（不经
  bash 沙箱）；`/api/dsh-ssh/*` 与终端 upgrade 先采用宿主 connection 准入，缺失或拒绝时
  回退严格 loopback（转发头本身绝不放行），隧道只监听 `127.0.0.1`。
- `proxyCommand` 是由宿主进程以其权限执行的 shell 命令（与 `ssh(1)` 执行同一行的
  信任模型）：只来自用户 0600 配置文件；agent 工具只暴露是否配置、不暴露命令原文，
  agent 也不能创建 / 修改主机；POSIX 按进程组回收子进程，Windows 只杀 shell
  （已知限制）。
- Agent 转发（`forwardAgent`）按主机选择性启用、默认关闭：启用后远端可以**以本机身份**
  用本机密钥完成认证，这类信任只能由用户在 GUI 里逐台给出。本地端点（主机配置的 agent
  路径 → `SSH_AUTH_SOCK` → Windows 原生 OpenSSH 命名管道）必须解析出结果，解析不出就
  **报错掉线**，不能悄悄不转发；服务端拒绝该请求时必须把服务端错误原样抛出，禁止降级成
  未转发的会话。README「安全模型」是这条的用户侧表述。
- `agentPath` **不是机密**（它是地址串，不是凭据）：留空表示自动检测，任何情况下都要照常
  提交。主机表单里只有密码与私钥路径走「编辑时留空即保留旧值」的规则——把 agent 路径也
  当 secret 会让 PATCH 丢掉整个 `auth` 块，静默保留旧的认证方式（#1910）。
- 跨插件服务 `dshSsh` 是**宿主进程内的能力面，不是网络面**：装载进本宿主的任何插件都能
  经它执行远程命令、传输文件，可达范围与 `ssh_*` 工具相同，没有按消费方的权限分级。
  它只交出主机的公开字段，`proxyCommand` 原文与任何凭据永不外露；纪律见下节「宿主服务
  dshSsh」。

## 受管密钥

- 受管密钥登记本机路径或用户导入的私钥正文、可选口令与备注；路径型只 stat，不复制源文件。
  浏览器只收到来源、hasPrivateKey、hasPassphrase 等存在性事实，不收口令或私钥正文；dshSsh /
  agent 主机投影仍不含密钥材料，面板专用投影才带 keyPath / managedKeyId 供匹配。
- 主机持久形状是 auth.keyPath 或加密的 auth.privateKey，外加 passphrase。表单的 managedKeyId
  由 Host 在 create/update 前解析并剥离；自动匹配只改变显示，只有用户显式选择才重新应用受管
  密钥，避免保存无关字段时覆盖旧主机凭据。受管记录的编辑 / 删除不改写主机或私钥文件，确认框
  必须列出引用主机。

## Agent 工具面

- 六个工具 `ssh_list` / `ssh_exec` / `ssh_upload` / `ssh_download` /
  `ssh_tunnel` / `ssh_cluster`，GUI 与 Agent 共享同一份主机配置。
- Agent 只能用**用户在 GUI 配置过**（或从 `~/.ssh/config` 导入）的主机；别名
  未配置时先告知用户去 GUI 配置，不得臆造。

## 宿主服务 dshSsh（跨插件复用）

- 服务面唯一事实源是 `src/service.ts`：`DSH_SSH_SERVICE` / `DSH_SSH_API_VERSION`、服务类型
  与 `declare module` 都在这一份 import-free 文件里。消费方包**同形重述**它并按服务名
  取值，禁止 import 本包 `src/**`；也不为某个消费方在服务面加特例成员。
- 服务面是 `SshEngine` 的薄转发，成员固定为 `apiVersion`、`hosts.list()`、
  `hosts.find(alias)`、`exec`、`openChannel`、`upload`、`download`：不复制引擎逻辑，
  不加目录树、PTY 终端、隧道或集群成员。`openChannel(alias, command, { signal })`
  转发 `SshEngine.openExecChannel`，交出共享连接池上一条长驻远端 stdio 通道（非 PTY）：
  行协议、超时与进程回收由调用方负责，关闭前占用池的在途槽位。`openChannel` 在打开超时（15s）或 signal abort 时本地收敛通道并释放 `withClient` 的 `inFlight` 槽位，不对共享池连接调用 `client.end()`；四个 `on*` 订阅返回可选退订函数（类型 `void | (() => void)` 以保持旧实现兼容）。`dsh-task-board-ssh` 的 `contract.ts` 对后增的 `openChannel` 记为可选成员以保持旧版 `dshSsh` 服务可注入，`DshSshChannel` 成员签名由 AST 对齐测试钉住。
  需要新的引擎能力先加进引擎，
  再由服务面转发。
- 服务面不交出机密：`hosts.*` 只给 `SshHostSummary` 已公开的字段，`proxyCommand` 原文
  投影掉（与 `ssh_list` 同一规则），密码 / 口令 / 私钥路径 / agent 路径永不出现；
  `tests/service.test.ts` 逐字段钉住这条。给 `SshHostSummary` 加字段就等于改服务面：
  同批更新该断言，并先确认新字段不是机密。
- 发布时机跟随总开关：在 `sync()` 里与其它面同批 `ctx.provide`、同批撤走，停用或卸载即
  释放依赖方的 inject 作用域。不得改成无条件提供，也不得绕过 `sync()` 常驻。

## 面板与终端会话

- client 半区经官方槽位注册**原生中栏面板**：`native-panel.tsx` 往 shell 自己的
  面板列表（`sidebar.panellist`）贡献一行、往布局的 keyed `main` 槽贡献页面，
  并驱动 `ctx.layout.selectPanel`——与任务看板、技能中心同形，行盒 / 标签 /
  高亮 / 折叠轨道归 shell，本包不再 DOM 接管中栏。
- 页签、hosts 页的「连接」请求与**终端会话 id** 存在 `panel/controller.ts`：
  布局只在面板被选中时挂载页面，组件本地 state 会在切面板时丢失。
- **PTY 会话归 Host**（`src/engine/terminal-sessions.ts`）：会话按 id 存活，
  视图卸载只 detach、重新挂载按 id reattach 并回放滚动缓冲；只有显式
  `close` 帧、远端退出后的宽限期到期或空闲回收才结束会话。路由层只做
  connection 准入或 loopback 围栏与 socket 接线，会话表随路由注销一并 dispose。
- **终端多标签（#1950）**：标签与其状态（alias / host session id / status / 待答
  2FA / 关闭失败）都存 `panel/controller.ts`，视图只保留**一个 xterm**，切 tab 是
  重绑这一个终端而不是叠终端。切走已 ready 的标签只 detach，切回按 sessionId
  attach 回放。
- **ready 之前不得 detach**：此时没有 sessionId 可回连，丢掉 socket 等于把 Host
  上的 connecting 会话晾成无人认领的孤儿 PTY（参考实现在这里的缺陷）。连接交给
  controller 的 `adoptTerminalLink`，拿到 id 后按意图 detach 或 close；
  `reclaimTerminalLink` 让切回的标签复用同一条连接，不重复开 PTY。
- **意图在 ready 时现读**：`adoptTerminalLink` 的 onReady 必须从当时的登记项读取
  intent，不能沿用认领闭包里的值；关闭仍在连接的标签时 `closeTerminalTab` 把意图
  改成 close（而不是丢弃登记项），否则 ready 之后仍会 detach，留下无主 PTY。
  视图里 tab 已不存在且未 ready 的 socket 同样以 close 兜底。
- **认领期间不丢输出**：adopt 期间 `onOutput` 写入该标签保留画面，取回 socket 时先
  画出来再继续写入；每次绑定（新开 / 切回 / exited 重绘）都要先按"这块屏当前属于别的
  标签"清屏，否则会串台。
- **2FA 答案按标签隔离**：挑战与答案（`authPrompt` / `authAnswers`）都存标签记录，
  后台挑战不得清当前输入，提交只发当前标签自己的答案；视图不持有答案状态。
- **远端 exit 只清 sessionId**：标签、位置与最后一屏输出保留，不得删标签，也不得
  让 placeholder 盖住画面；只有"没有任何标签"时终端区才显示 placeholder。
- **关闭标签与可证明关闭探测**：close 探测状态放在 `PanelController.requestTerminalClose`（放视图局部 `useRef` 会在切面板重挂后丢失）。
  非前台已 OPEN socket 的关闭走 `api.closeTerminalSession`：短暂 attach 后发 `close` 帧，不新增 HTTP 路由；
  判定是"会话是否已不在运行"：帧落到已 OPEN 的 socket，或 Host 回 `exit`（未知 id 回 `terminal session expired`）
  都算已关闭；socket 报错、打开前关闭、或在有界等待（默认 5s）内无结论则算未证明，保留标签与 sessionId 并报
  `closeError`。`connected` 但 socket 尚未 OPEN 的 attach 关闭本地 socket 后也转该探测，不依赖未 OPEN socket 的 `close()` 投递；
  未 ready 新连接仍走 `adoptTerminalLink(..., 'close')`。同一标签的并发关闭调用复用 controller 里同一个 in-flight 尝试
  （切到前台再点关闭也只 join 该探测，不另开竞争探测、不提前删标签）。探测回调仅在仍是当前 token、tab 仍为
  `connected` 且 `sessionId` 未变时落地（成功才移除标签，失败才写 `closeError`）；`closeError` 在 ready / exit / fail
  时清除，陈旧失败绝不复活 `closeError`，绝不因为关不掉就静默移除标签。
- **终端 socket 走外壳公布的 Host**（`src/client/api.ts` 的 `terminalSocketUrl`）：
  应用交付的页面（桌面版 `dsh-app://app/`）不能在自己的 scheme 上升级 socket，
  但外壳已经通过官方钩子 `__DSH_TRANSPORT__.streamBaseUrl` 公布它拥有的 Host
  authority 并改写该 Host 的握手，因此在这种页面上改拨该地址（仅当它是可解析、
  无 userinfo、authority 非空的 http(s) origin）。网页始终按自身 origin 解析，不读取
  旧远程通道的 `ownsHost` 标记；无论本机页面还是远程页面都留在门控通道里。
  宿主侧由官方 connection 准入或 loopback 围栏裁决，远程页面不能自行绕过。决策见
  `.agents/notes/implemented/bug-fix/2026-10-02-ssh-terminal-dials-shell-owned-host.md`。

## 多设备远程项目聚合与会话回传
- 聚合配置（`~/.dsh/dsh-ssh-projects.json`）与热启动元数据缓存（`~/.dsh/dsh-ssh-projects-cache.json`）
  均以 0600 原子写入，只存非机密聚合开关、路径覆盖、手动固定目录与项目/会话元数据，绝不落盘凭据或会话正文，
  也不改动 `SshHostSummary` 与跨插件服务 `dshSsh` 的字段契约。
- 远端探测与会话读取优先走每主机常驻 worker（`RemoteProbeWorker`）：经 `SshEngine.openExecChannel` 复用
  一条长驻 `node` 进程通道，脚本优先按内容 sha256 前 32 hex 复用远端 `${DSH_HOME:-$HOME/.dsh}/.dsh-ssh-worker-<hash32>.js` 缓存（0600 原子 tmp+mv 安装、超 24h 旧 hash 清理，缓存模式设 `DSH_SSH_WORKER_CACHE=1` 不自删）；仅在本进程内已对同 engine+alias 安装过该 hash 时先试单通道缓存快路径（`sh -c` 校验存在与 `wc -c` 字节数后 exec node，4s 未 ready/异常即关闭尝试通道干净回落），未命中或失败回落原 `mktemp` 上传并自删路径并顺手原子安装缓存，监听回调带 `this.channel === channel` 守卫防旧尝试通道迟到事件串扰；远端按递归 `fs.watch`
  变更代次 + 基于 `process.hrtime.bigint()` 单调时钟的 30 秒 TTL 短路无变化探测（抗墙钟回拨），并缓存会话头首行、projcache JSON 与同版本解析结果。worker
  启动或请求失败时回退到一次性 `SshEngine.execStream` 路径（经 stdin 传脚本与 JSON 参数避免 shell 注入与
  `ARG_MAX` 限制）；两条路径都先校 `realpath` 位于远端 `$DSH_HOME/sessions` 内并做 `fileVersion`/`afterSeq`
  增量对比、远端投影 + gzip 压缩（缺失 zstd 时回退压缩流由本地 Host 解压并入有界 LRU 缓存）。
  `invalidateAlias` / `dropAlias` / `dispose` 必须释放对应 worker 通道。
- 冷启动探测缓存：完整索引探测（worker 或一次性脚本）在远端 `$DSH_HOME/dsh-ssh-index-cache-v1.json`
  （$C）写入 0600、原子 rename 的快照（上限按 UTF-8 字节 `Buffer.byteLength(..., 'utf8') <= 1048576`，超限时
  同时删除旧 $C 与 $S；tmp rename 前用 `fs.utimesSync` 把 $C mtime 回拨到 `Math.floor((scanStartMs - 2000)/1000)`），
  并紧随写入伴随戳文件 `$C.stamp`（$S，0600 原子写，内容 `scanStartMs`，mtime 精确设为 `scanStartMs / 1000`）；
  无存活 worker 且非强制刷新、非 Windows 远端时，manager 先经 POSIX shell 戳检查（要求 $C 与 $S 均存在，
  跑 `find -H` 对参数路径跟随符号链接并做分组 `-newer $S` 或 `-cnewer $S` 检查覆盖 sessions / storages / profiles /
  settings.yaml / host-turn 套接字 / 镜像登记文件 / 解析出的 dsh 二进制——`-H` 检查软链目标 dsh，`-cnewer` 抓 utimes 回拨 mtime，
  2 秒回拨只作用于 $C 不作用于 $S 所以不误判扫描前写入的文件）命中快照；`find` 失败、$C/$S 缺失（旧无 .stamp 判 miss 重建）或解码不通过一律按 stale/miss 回退到完整探测，`miss` 时丢弃 previousFingerprint 强制重写缓存。
  `decodeIndexCacheCheck` 只接受 version、inputKey、ok、dshPath 全部匹配的 fresh 信封。DSH 安装目录自带的
  preset 文件不在戳覆盖范围（由下一次完整探测更新）。
- HTTP 路由（`/api/dsh-ssh/projects*`）与 WebSocket 升级（`/api/dsh-ssh/projects/stream`）与终端路由共用
  同一 `allowed(req)` 准入与严格 loopback/同源围栏；路由停用时只停流（`stopAllStreams`），插件销毁时再
  `dispose`；删除主机时同步 `remoteProjects.dropAlias` 清理配置、缓存、watcher 并脱离本机追踪的远端跟随流（不连带取消仍在远端运行的 detached 回合）。
- **同步授权、局部隐藏与取消**：远程读取只由明确开启某设备「左侧聚合」或手动刷新授权；记住或切换设备范围（含 Hero）、恢复 localStorage、页面可见性变化均不得同步未聚合设备。`remoteProjectsAutoRefresh` 默认关闭且热更新，仅在开启后每 60 秒刷新可见且 enabled 的设备；`showSidebarDeviceSelector` 默认开启且热更新，关闭仅注销 `sidebar.session.action` 的 HOC，不隐藏 Hero、SSH 面板或远程项目树。设备本机配置的可选 `ignoredProjects` 只由本机配置写入，`manager.listDevices/syncDevice` 投影必须过滤忽略路径的项目及 `cwd` 匹配的未分组会话（保留原始暖缓存以支持立即恢复，明确固定同路径时从忽略表移除）；`ProjectsTab` 每个项目 chip 均可移除并列出已隐藏项目供恢复，不修改远端 DSH 数据。浏览器 `AbortController` 信号经 `syncRemoteProjects`、同步路由的响应关闭监听传到 `manager.syncDevice/syncAll` 与远端探测传输；中止必须停止在途传输且不写入设备错误或退避，`syncingAliases` 与取消按钮同步清除状态。
- 浏览器半区经官方 `sidebar.session.action`（hoc）与 `conversation.hero.options`（list）注入设备下拉入口，经 `main`（key `ssh-remote-session`）承载远程会话视图，并在 `[data-sidebar-scrollport]` 内把远程项目排进左侧栏统一工作区列表（与本地工作区共用行样式，跟随官方分组、排序与归档筛选，折叠为窄轨时自动退让，不改动官方 `WorkspaceBrowser` 内部）。设备选择器与官方新会话按钮是 `.newSessionRow` 同一 flex 行的同级项（官方 `Menu` 外层 `className` 设 `display: contents` 且用 `anchorRef` 指向触发器），外层不引入宽度占满的容器；触发器只显示单个范围标签（不并列计数小字），标签 `flex: 0 1 auto`、高度随新会话按钮 `stretch`，Claude Style 下只对本插件触发器保留可收缩的有标签布局，图标与文字均不得被压成不可见的图标按钮。侧栏下拉复用官方 `Menu` 的原生材质、键盘遍历与 `footer`：菜单宽度/左缘/最大高度经 `useLayoutEffect` 写入 body 的 `--ssh-sidebar-menu-*` CSS 变量（尺寸属性内禁用 `anchor()`）并与新建会话行对齐收在侧栏内，仅 viewport 滚动而底部操作固定；选中态用整行底色填充，右缘留给「聚合」图钉列，不与勾选图标并列。新建会话 Hero 的设备下拉只选择执行设备、不列项目；当选中远程设备时以更低的 priority 动态遮蔽官方 `conversation.hero.workspace` 菜单（本机时撤销遮蔽），让 Hero 工作区选择器列出该设备的远程项目并支持搜索与添加远程项目；选中项目后停留在首页并记录待选远程工作区，不直接跳转。远程态下 Hero 输入框的 Enter 与发送按钮由 `hero-submit.ts` 接管：先经官方 `SessionInput` 门面（`conversation.input.for(sessions.scope(sessionId))` 的 `setDraft('')` 与 `removeAttachment`，同步官方 input store，禁止访问 `__lexicalEditor`/`_pendingEditorState`/`_nodeMap` 等私有字段；门面不可用时回退 DOM 选区 + `execCommand('delete')`）清空草稿与图片附件，再把 prompt 交给该远程项目的草稿会话；未选工作区时只打开远程工作区菜单。Hero 模型/权限/预设遮蔽（`shadowHeroSlot`）的 DOM 门槛只认主 Hero（`[data-conversation-content][data-content-phase="hero"]:not([data-conversation-variant="embedded"])`），且组件内部消费 `HeroRemoteMainScopeContext`（由 `conversation.hero.frame` HOC 按 owner `hero` 提供），非主 Hero 帧内一律不渲染远程控件。官方工作区 chip 仍是锚点，只在远程态临时替换其标签文本并在卸载时恢复。所有主题下会话元数据都是标题后的行内可省略项（本机行最多占行宽 38%，远程行与工作区头最多占 40%），标题保留 `min(50%, 112px)` 的宽度下限，空间不足时先收缩并省略元数据、长分支不得把标题压到不可读，不引入副行、绝对定位或固定官方行高；远程会话行保持 28px 单行布局。`sessionRowMeta`（`both | branch | device | none`，默认 `both`，热更新）筛选元数据种类：分支只放会话行；设备在分组视图只放工作区头右侧（远程头为状态点 + 别名，本机官方头 `[data-row-key^="workspace:"]` 在标题后、末尾操作区之前插入标签，仅当「全部设备」混有已聚合远程设备或 `showLocalDeviceName` 为 true 时显示，后者显示主机名、否则显示「本机」），分组视图的会话行一律不再带设备；单列表视图没有工作区头，远程行与开启 `showLocalDeviceName` 的本机行才在行内带设备。`none` 隐藏全部元数据并清除注入节点。镜像远程会话经 `conversation.session.header.actions` 显示设备标签（菜单：打开终端 / 刷新此设备 / 管理 SSH 设备）。添加远程项目对话框打开即浏览目标设备主目录，提供面包屑、回车浏览、隐藏文件夹开关与重复路径拦截。元数据经 `POST /api/dsh-ssh/projects/session-meta` 按设备批量读取。
- **工作区头插槽与会话目录投影**：`sidebar.workspaces.header.action` 经 `slots.inject` 探测承载唯一语义匹配的操作「添加远程项目」（`DeviceSelector.tsx` 的 `WorkspaceHeaderAddAction`：单个 `Button` + 16px 图标 + `Tooltip` `side="bottom"`/`delayMs={500}`/`portal`，`busy` 或无设备禁用；绝不把远端路径传给 owner `addWorkspace`；点击只开既有 body portal `AddRemoteProjectDialog`）。仅当 `slots.register` 成功且该注册存活期间 `controller.workspaceHeaderAddActive === true`（`SidebarDeviceAction` 底栏据此隐藏重复 `add` 项）；槽位未声明、被撤回或 `register` 抛错（回调内必须自捕，严禁抛出到 `SlotRegistry` 的微任务重抛）一律保留旧底栏完整实现。设备范围筛选、全量同步、管理设备、逐台 pin 留在 `sidebar.session.action`，不强迁到工作区头。会话目录投影由 `session-parser.ts` 维护（该文件除 `node:zlib` 外不得新增运行时 import，否则远端 `__SESSION_PARSER_MODULE` 无此依赖）：`workingDirectory` 初始 `header.cwd`、仅 `workspace-root/change` 更新（废弃 `working-directory/change` 只动兼容 `sc.cwd`），`workingDirectoryHost` 取 `data.host`（无 `host` 清 `null`），新增标量键必须在 `createParserState` 预初始化以保证 `Object.assign` undo 回滚干净；经 `sliceSessionPage` / `remote-scripts.ts` `result` / `RemoteSessionReadOutput` / `manager.ts` 非 unchanged 页 / `RemoteSessionPage` 透传到 `ActiveRemoteSession`（`undefined` 保留旧值，`null` 清除）。纯解析在 `src/remote-projects/working-directory.ts`（`resolveSessionWorkingPaths` / `localWorkingDirectoryOf` / `localSessionWorkingDirectory`）：`localDirectory` 优先 `workingDirectory` 回退 `cwd`/`projectPath`，`executionDirectory` 在 host 非空时取 `host.cwd`。`SessionPanel` 显示 `localDirectory` 并在 host 非空时渲染 `data-ssh-exec-host` 行；文件树/Git/文件读写 `cwd` 用 `localWorkingDirectoryOf` 保持 host realpath 包含根不变，相对图片/产物路径基目录用 `executionDirectory`；本机侧栏分支查询优先 `workingDirectory`；`promptSendFrame` 回合 `cwd` 不改。
- 每台设备新发现的工作区及未分组会话默认展开，列表展示全部可见会话；用户手动折叠的项目在后续设备刷新中不得被自动重新展开。
- 宿主回合桥（`src/remote-projects/host-turn-server.ts`）仅在 POSIX 上创建 `$DSH_HOME/dsh-ssh-host-turn.sock`（0600，仅同一系统用户可连），请求交给远端 DSH 宿主的 `sessionController` 执行；Windows 或宿主桥不可用/不可达时回退到 `dsh --profile sdk-preset` stdio JSON-RPC 启动器（`remote-scripts.ts` 的 `buildRemoteTurnCommand` / `buildRemoteTurnStdin`；`dsh-headless` one-shot runner 会拒绝 `agentPreset !== null` 的会话，故回退统一用 `sdk-preset`）：回退子进程原生按会话日志挂载预设，常驻加载远端已安装的 `dsh-liangshen` 声明并按其 `engines.dsh` 范围在候选 `dsh`（含 macOS 桌面应用内置 CLI）中挑选兼容运行时（`satisfiesDshVersionRange` 对齐 `semver.satisfies(v, r, { includePrerelease: true })` 语义，不绕过版本门禁），继承 `profiles/headless/cordis.patch.yml` 的模型/MCP 补丁并以原生 `contentBlocks` 发送图片。发送失败恢复草稿时保留 `active.error`，并在输入框上方展示可关闭错误条（`applySnapshotPage` 对后台 snapshot 保留错误，仅新发送、主动刷新、完成、手动关闭或传输层断线恢复后清除）。非桥回退回合在远端以独立会话（detached）启动器运行，事件落盘在 `$DSH_HOME/dsh-ssh-turns/<runId>/`（目录 0700、文件 0600；已完成目录完成 30 分钟后清理、非存活残留 24h 清理，存活运行绝不清理），`status.json` 由 runner 自身原子写入（启动即写入自身 pid 与 sessionId，结束写 done/exitCode），本地 SSH 流只作跟随器 tail 事件并定期发本地心跳；浏览器 WS 断开、`stopAllStreams`（HMR/停用/dispose）只脱离本地跟随器，不得取消远端回合。只有用户显式 `cancel` / `cancel-session` 才向远端启动器发停止信号；`status.json` 记录 `pidStart`/`childStart` 启动标识（`/proc/<pid>/stat` 最后 `)` 后 split 索引 19，缺失时回落原 `pidAlive` 兼容旧夹具），ACTIVE_RUNS 与 CANCEL 在 `pidStart` 存在时核对一致才判活/发信号（PID 复用不判活也不发信号），CANCEL 的 `childLive` 分支真实发 SIGTERM 成功才计入 `signalled` 且 1200ms 后 SIGKILL 前重核启动标识；按 `sessionId` 取消时即使无 `status.json` 也写 `session-cancels/<sha256(sessionId)>.json`（目录 0700、文件 0600 原子写），runner 启动在原 runId `cancel.json` 检查处同步检查该会话标记（匹配 sessionId 且 `requestedAt >= START_MS - 5000` 则消费删除并 exit 130，过旧删除放行新回合，超 24h 标记顺带清理）；CANCEL stdout 保留 `ok`/`signalled` 并新增 `markerWritten` 布尔（成功写会话或 runId 标记为 true），Host `signalDetachedTurns` 在 `signalled` 为 0 时把 `markerWritten === true` 计为 1 使 `cancelDetachedSession` 返回已接受；宿主桥在线时，全量与 unchanged 设备同步都对未闭合会话批量查询 host-turn `session-states` 并同时复查 detached，按每个 session 的真实 `state.running` 清除陈旧转圈；旧桥或探测失败保守保留原状态。`resolveSessionRunning` 同时认可经探测仍存活的远端 detached 运行（5s TTL 缓存，仅探测成功时刷新，探测失败保守保持原运行态不误报空闲），使本机重启或 HMR 后运行态仍准确；前端断线只清除仍等于断线文本的传输错误（`transportErrorMessage`），不误清新到达的真实错误。
- **原生会话镜像**：打开/新建远程会话优先把远端父会话与 `subagent/catalog` 子会话日志镜像成本机 live Session，由官方对话、会话面板（子智能体/后台任务）与子智能体线程渲染；`session-parser.ts` 与内嵌 `remote-scripts.ts` 的原始读取模式（`raw: true` + `afterSeq`）只由镜像使用。`RemoteSessionMirror` 通过官方 `sessionData.create(open)` 与 `sessions.prepare/enter/announce` 维护 live 会话，以 `$DSH_HOME/dsh-ssh-mirrors.json`（0600）保存本地 id / 远端计数 / 跳过的可忽略 seq 与 segments 映射；实时轮询追加事件必须换算 `surfaceOp`、`sourceEventSeqs` 以及 compaction 事件的 `shadowedRange`/`shadowedSeqs`/`omittedSeqs`，跳过 `ignorable` 插件记录时保持 seq 映射。`parseMirrorEvents` 用 `decodeMirrorSeqRanges` 展开 JSONL `sourceEventSeqs` 的 `[start,end]` 区间编码；初始 seed 与增量同样跳过 `ignorable === true`，`mapSurfaceOptions` 换算 `surfaceOp.replace` 与去重后的 `sourceEventSeqs`（跳过未镜像的忽略源引用不抛错），每批先预构造 tuple 再经官方批量 `session.append(tuples)` 成功后才提交 `remoteEventCount`/`skippedSeqs`/`localSeqByRemote`/`segments`/`fileVersion`。非空壳新建镜像的 `localId` 为 `<remoteId>-<aliasHash8>`（跨设备同 remoteId 不撞号），新建 prompt 壳 `createMirror` 仍保持 `localId === remoteId`，旧持久化记录由 `findRegistryByRemote` 保留原 localId，`mirrorTargets` 下发映射。`session-parser.ts` 的 `readContextInfo` 用 `nonEmptyString` 统一非空规范（不 trim）。客户端经 `uiWorkspace.openSession` 打开镜像会话，侧边栏隐藏镜像本机行；针对镜像 id 的 `remote.session.prompt/cancel` 与 `remote.subagents.prompt/interruptByUser` 由 `mirror-prompt.ts` 经共享 method-interceptors 链（`shared/client/method-interceptors.ts` 的 sync-shared 副本，与 dsh-agents Harness 镜像等客户端拦截在同一条链上共存、HMR 不重挂覆盖）拦截并转给 `/api/dsh-ssh/projects/mirror*` 路由，新会话通过 `/projects/mirror/new` 创建空壳后以 `freshSession` 在远端创建同 id 会话；原生输入支持文本与图片：镜像 id 的 `fileUpload.uploadImage` 经同一协作链转给 `/projects/prompt-image`，普通父镜像的 `{ type: 'file', receiptId }` 再由 `promptMirror` 还原为 `runRemoteTurn(images)`，本机 id 原样放行。原生 `remote.session.attachment` 从所属远端回读图片；headless 仅在 `session/prompt` 成功后发出 `turn_started`，预接受失败保留 receipt 供重试；准入超时取消 active run 并清除 pendingPrompt，迟到接受帧不得消费 receipt；ready 草稿经 `conversation.releaseDraftAttachment` 释放时同步删除对应 `pimg-*`。旧自绘远程会话视图仅作为宿主缺少镜像路由与右侧栏侧边对话的回退，必须保留并继续通过测试。镜像 id 到远端 `(alias, remoteId)` 的映射经各镜像/动作路由返回的 `mirrorTargets` 与 `GET /projects` 下发客户端并合并进 controller；`targets()`/`mirrorTargets` 元素形状固定为 `{ localId, alias, remoteId }`，子镜像的 `parentLocalId` 与 `subagent/descriptor` mode 分别经旁路 `mirrorParents`/`mirrorModes` 下发（不改 `targets()` 形状）。子镜像 `localId` 带 `-<aliasHash8>` 时，目录子会话必须在父 `createEntry`/`applyEvents` 追加日志之前递归预镜像（`catalogChildIds` 跳过 `external`，不作为本地 DSH 会话镜像），随后 `applyEvents` 在 `session.append` 前把非 `external` 的 `subagent/catalog` `data.childId` 改写为本地子镜像 `localId`（`external` 保留远端 id），上游 `subagentCatalog` 投影（`sessionData` 前插 fold + `publishView` 批尾发布）原生产出本地 id；**严禁**补丁/包装 `sessionProjections` 的 `getProjections`、`listeners`、`eventListeners` 或经 `Proxy`/`Object.defineProperty` 拦截监听器。`RemoteSessionMirror` 存活期经 `ctx.on` 订阅 `workspace/session-deleted`（`{ sessionIds }`）与 `api-session/removed`（`sessionId`），按本机 `localId` 匹配（不拿本机事件 id 去撞 `remoteId`）清理 `registry`/`byRemote`/live `entries`（detach + close）及指向被删父 `localId` 的级联子镜像记录并原子写回 `dsh-ssh-mirrors.json`；普通 release（`session/disposed`/`api-session/added`）、`workspace/session-stop` 与 `dispose()` 不清除登记表，`dispose()` 同时退订这两个事件，在途 `syncEntry`/`createEntry` 用 `removalEpochs` 防止删除后复活写回。`createEntry` 经 `creatingEntries` 按 `localId` 单飞防并发重复 `create`/`enter`；`mode` 持久化进 `MirrorRegistryRecord.mode` 由 `applyEvents` 增量维护，重启后 `modeMap` 直接从 registry 读取。直接 `openMirror` 子会话时解析/镜像本地父会话使 `header.parentSession` 等于父 `localId`（`visited` 祖先集合与在途父 open 的确定性 `pickLocalId` 防循环 `parentSession` 死锁）。客户端 `mirror-routing.ts` 包装 `sessions.subagentAddress`（`unknown` mode 升级为 `mirrorModes` 真实 mode，保证 continuable 子会话 `ModelSelect` `available`）、`sessions.retain`、`uiWorkspace.openSession`（规范化为本地子 `localId` 的子代理地址并合并激活请求），并对镜像 id 接管 `remote.forgePanel.follow`（返回保持打开、不产帧的空闲流直到 abort/dispose，使 `disconnected` 保持 false，禁止对本机不存在远端 cwd 跑 `git` 或触发 `origin: 'subagent'` 拒绝）与 `revisit`/`refresh`（返回 `{ ok: true, value: null }`）。镜像会话的显式切模型（`remote.session.selectModel` / `remote.subagents.selectModelByUser` 对镜像 id）由 `mirror-prompt.ts` 转给 `POST /api/dsh-ssh/projects/mirror/model` → `selectModelMirror` → `manager.selectRemoteModel` → host-turn `select-model`（远端子会话调 `subagents.selectModelByUser`，普通会话调 `sessionController.selectModel`），随后 `syncEntry` 拉回远端 `model/selection`；严禁在本机对镜像会话调 `selectModel`（会本机 `resolveAgent`），桥不可达或不支持（`ssh/host-turn-model-unsupported`）时路由与客户端保留原始 `code` 返回错误 toast；`selectModelMirror` 对 registry 未激活记录先 `openMirror` 自愈，`selectModelByUser` 仅对 `mirror session is not open` 错误回退本机，客户端 `ensureMirrorLive` 成功一次后按页面生命周期去重（失败重试），`acceptMirrorMeta` 回填后调 `commit()`。`mirror-session-actions.ts` 只对镜像 id 拦截 `remote.session.rename/fork`、`workspaces.archiveSession/unarchiveSession/pinSession/unpinSession`、`remote.sessionStatus.mark` 并转给远端会话动作，非镜像 id 一律放行原方法；拦截 `ctx.workspaces` 而非 `ctx.remote.workspace`（后者返回值会被 `ClientWorkspaceModel` 写进本地 pinned/archived 集合），成功返回非 `undefined` 哨兵（共享链语义：handler 返回 `undefined` 即透传给下一中间件/原方法，绝不回退重入）；`workspace/session-active` 转成 `name='WorkspaceArchiveError'` 且带 `rpcError.details.activity` 的 Error 交给官方确认弹窗。远端 reading 经 host-turn `list-reading` 拉取（由 HTTP `/projects/sync` 路由与动作路由合并进 `device.reading`，不塞进 `manager.syncDevice` 热路径以免干扰既有桥接尝试计数），并按不覆盖本地更新 `completedTurn` 的规则写入 `uiSession.sessionStatus.reading.accept`，供官方快捷键与菜单读取。
- **远程会话行与本机一致的操作**：侧栏远程行支持 hover `...`（contextMenu 按钮样式）与归档/置顶快捷按钮、右键与 ContextMenu/Shift+F10、双击标题重命名、未读/失败 StateDot、置顶 pin 标识、镜像主视图选中高亮（controller `activeMirrorKey` 由 `retainedBy.mainView > 0` 且 `activePanelId === null` 计算）及归档行点击拦截提示。菜单使用独立 contextMenu target 家族 `'sshRemoteSession'`（不向官方 `target: 'session'` 塞远端 id 以免命中本机镜像行或本地 workspace 集合），通过官方 `ctx.contextMenus.register` 注册 6 项（order 100/200/250/300/450/600、官方 `contextMenu.icon` key、`commandId` 用官方 `session.rename/toggleRead/fork/archive`、archive 项 `afterContent: true` 与分隔线与官方 `registerSessionMenus` 一致），文案优先读官方 `workspace` locale 命名空间、缺失回退 `projects.sessionOps.*`（zh/en/ru 同步维护）。远端动作统一走 `POST /api/dsh-ssh/projects/session-action` → `manager.mutateRemoteSession` → host-turn `session-action` 在远端调 `sessionController.rename/fork`（fork 省略 `origin` 才进侧栏，标题递增交给官方 `ClientSessions.fork` 或本地菜单流程）、`workspaceController`/`workspaceRegistry`、`sessionStatus.mark`；仅当桥套接字不可达（`ssh/host-turn-unavailable`）时 pin/archive 回退离线 0600 原子改写远端 `storages/workspace.json` 的对应数组，业务拒绝绝不绕过。
- **本机对齐的远程会话界面**：远程视图复用官方设计语言，头部提供会话面板（环境/用量/活动）与右侧栏开关，回合过程按轮折叠并在页脚显示用量/复制/时间，实时回合中乐观回显在耐久 `user/message` 到达后去重；实时事件与耐久日志重叠，渲染前必须剔除已投影的 tool call、reasoning 与 text，把剩余实时活动并入当前回合过程组，回合结束前不显示用量页脚。右侧栏引导页提供文件（远程目录树 + 预览/保存）、侧边对话（经宿主桥 `fork-side` 在远端 fork `origin: 'side'` 会话：控制器有 `forkSession` 时按官方 sidechat `fork.ts` 语义走 `forkSession`——`latest-started` cut、`meta` 记 `origin: 'side'` 与 `parentSession`、拒绝 subagent/side 源、`beforePresetMount` 清 inbox、`afterPresetMount` 按继承 `todo/write` 与投影清 todo/plan/goal——无 `forkSession` 时回退 `controller.fork({ sessionId, origin: 'side' })`；普通 `session-action` fork 不变）、Git（只读状态/差异）、线索收集（上下文注入与引用文件）与任务管理（`todo/write` 投影）。文件读写必须经 `realpath` 限制在会话工作目录内（1 MB 文本上限），Git 只执行只读命令；`session-parser.ts` 是解析、投影与切片的唯一事实源：远端 `remote-scripts.ts` 的 `SESSION_READ_BODY` 经 `session-parser-source.ts` 取构建期 `ts.transpileModule({ target: ES2018, module: CommonJS, removeComments: true })` 转译字符串（`session-parser-source-plugin.mjs` 挂进 `tsdown.config.ts` 的 `lib.plugins` 与 `vitest.config.ts` 的 `plugins`，产物内联纯字符串字面量，不含 `fs`/`typescript` 运行时依赖；纯 Node 无插件脚本环境走回退模块按需转译），在远端包装成 `__SP` 调 `parseSessionJsonl` / `sliceSessionPage` / `createSessionJsonlProjector`，禁止手写第二份远端投影岛；远端常驻 `parsedCache` 在同截断参数下复用缓存项上的 `projector` 增量解析（仍受 `PARSED_CACHE_LIMIT` 16 项上限约束），远端只保留 `tryDecompress` 三级解压回退、`pcMeta` 合并与信封外壳。改字段或 `contextInfo` 非空规范（`nonEmptyString`，senderName/label 与 senderSessionId/senderId 首个非空回退）只改 `session-parser.ts` 并跑差分测试，`model` 无值时省略，`findSessionFile` 与 `locateSessionFile` 用同一 `session.v` 版本正则与优先级。增量投影用 `createSessionJsonlProjector`（与 `parseSessionJsonl` 共用 `feedSessionChunk` 单一状态机）：按最后换行符游标提交完整行、未换行尾行预览后经 undo 日志回滚、`slice` 前缀比对判纯追加（非纯追加自动全量 reset）并以脏索引写时复制保证返回快照不被后续 parse 篡改；Host `raw-zstd` 本地解析复用 LRU 项上的 `projector`（随 LRU 容量约束回收）。
- 右侧栏 Git diff 行色类经 `css['diff_' + kind]`（kind 为 `meta/hunk/add/del/ctx`）动态查找，`diff_add`/`diff_del`/`diff_hunk`/`diff_meta`/`diff_ctx` 五条规则必须保留；清理未使用 CSS 或 locale 键时必须先检查字符串拼接访问，不得删除仅被拼接键引用的规则或文案。
- **远程 Hero 外部 CLI Harness（`src/remote-projects/harness.ts` 与 `HeroRemoteControls.tsx`）**：外部 CLI Harness 复用 `dsh-agents` 发布的宿主服务 `agentsHarnessNative`（`apiVersion: 1`，`available`/`catalog`/`options`/`launch`）跑在远端设备上，本包按服务名同形重述接口、禁止 import `dsh-agents/src/**`。三条 `/api/dsh-ssh/projects/harness/*` 路由必须经 `guard`（`allowed(req)` + 方法检查）与 64 KiB `objectOnly` JSON 体、严格字段白名单，并校验别名存在于 `engine.find` 且 `cwd` 为无换行/NUL 的绝对 POSIX 路径；HTTP 只接受 `source`（`adapter` id 或 `profileId`）与模型/档位/权限/mode 钉住，绝不接受浏览器传来的 `command`/`args`/`env`/`settings`；`catalog` 投影严禁带出 `env`/`settings`/`command`/`args`/`settingsPath`。`agentsHarnessNative.launch` 返回的 `sessionId` 是 `dsh-agents` `NativeAgentMirror` 会话，绝不加入 `controller.mirrorSessionIds`（后续 prompt/cancel/权限/模型切换由 `dsh-agents` 客户端桥负责，`mirror-prompt.ts` 与 `mirror-session-actions.ts` 只认 `mirrorSessionIds`）；仅在 `controller.harnessSessionDevices`（`localStorage` 有界映射）登记供头部 `RemoteSessionDeviceChip` 显示设备。Hero Harness 输入仅文本：携带图片时不清理草稿并置 `heroHarnessError`；空文本提交直接忽略。启动采用单飞槽位 `heroHarnessActiveLaunchSeq`（非空即 `heroHarnessLaunching`，跨设备也不并发第二次启动）与单调序号 `heroHarnessLaunchSeq`：切设备/工作区/预设/新 Harness 只递增 `heroHarnessLaunchSeq` 使旧启动失效、不提前释放单飞槽位；晚到结果只登记 `harnessSessionDevices` 并在 `finally` 里按 `activeLaunchSeq === attempt` 释放槽位，绝不清草稿、不动 `activeSession`、不导航、不写新错误。当前启动成功时才先清 `activeLaunchSeq` + `commit`，再调 `onSubmitted`（`hero-submit.ts` 回调内必须核对 `readDraftText(input) === text` 才清 Lexical 草稿与附件），随后 `ensureSessionListed`（后再次核对 `attempt === heroHarnessLaunchSeq`）+ `openNativeSession`。选项探测同理：`resetHeroHarnessOptionsState` 在切 Harness/清选择时同时清 `optionsInFlight` 句柄、`optionsInFlightKey` 与 `optionsInFlightGen = 0`，`refreshHeroHarnessOptions` 只在 `InFlightGen === optionsRequest` 时复用在途探测，模型切换探测期间保留上一份 `options` 避免闪烁档位；档位来源只用已匹配模型的 `efforts`（缺失时用 `options.efforts`）或未钉住模型（`effectiveModel` 为空且 `matched` 为空）时的 `options.efforts`，绝不回退到硬编码 `DEFAULT_EFFORTS`；非推理模型 `efforts: []` 不渲染档位胶囊（未钉住模型上点档位只发送 `reasoningEffort` 而不带 `model`），`launchHeroHarnessSession` 经 `validatedHarnessEffort` 在模型已声明 `efforts` 且不含当前档位时不发送 `reasoningEffort`。

## 提交前检查

```sh
pnpm --filter @linxin666/dsh-ssh test   # store + 引擎单测（内嵌 ssh2 Server + 真实 sshd）
pnpm run typecheck
pnpm run build
```
