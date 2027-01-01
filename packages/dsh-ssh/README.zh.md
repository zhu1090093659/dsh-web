# dsh-ssh · DeepSeek Harness (DSH) 网页版 SSH 终端、SFTP 文件传输与集群运维插件

[English](README.md) | 中文

<p align="center">
  <img src="https://img.shields.io/npm/v/@linxin666/dsh-ssh?style=flat-square" alt="Version">
  &nbsp;
  <img src="https://img.shields.io/badge/DSH-%3E%3D0.4.1--alpha.2-4c6ef5?style=flat-square&amp;labelColor=454a54" alt="DSH">
  &nbsp;
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="License">
</p>

<p align="center">
  <strong>DeepSeek Harness（DSH）官方 Web GUI 与桌面客户端专属远程 Linux 服务器运维套件</strong><br>
  <em>多设备远程项目聚合 · xterm.js Web 终端 · 可视化 SFTP 传输 · 本地端口转发隧道 · 集群并发命令 · 6 大 Agent 工具</em>
</p>

专为 DeepSeek Harness（DSH）Web GUI 与官方桌面客户端定制的远程 Linux 服务器运维与集群管理插件：Host 进程内的持久连接池 + Web GUI 主机管理面板 + 基于 xterm.js 的 Web 终端 + 可视化 SFTP 传输 + 6 大专用 Agent 工具，全部通过官方 NPM SDK 实现，零修改侵入 DSH 官方源码。

## 能力

| 能力 | 说明 |
| --- | --- |
| 多设备远程项目聚合 | 将多台 SSH 设备上的 DSH 项目与会话聚合显示到本机左侧栏；在左侧栏新建会话行（`sidebar.session.action`）与新建会话 Hero（`conversation.hero.options`）注入设备选择下拉入口；支持远端投影 + gzip 压缩回传、`beforeSeq` 分页、`afterSeq` 增量同步、本地有界 LRU 缓存及经 WebSocket 实时流式续聊（优先走宿主回合桥，未运行时回退到 `sdk-preset` 运行时） |
| 主机管理 | 增删改查、搜索、连接测试；支持按环境 / 标签分组折叠与组内批量测试；配置存 `~/.dsh/dsh-ssh.json`，凭据加密落盘；支持密钥 / 密码 / ssh-agent 认证（OpenSSH agent，Windows 上仍可选 Pageant）、passphrase 密钥、导入私钥、ProxyJump 跳板机（多级）与 OpenSSH `ProxyCommand` 传输层（堡垒机客户端场景） |
| 受管密钥 | 「密钥」页签登记名称、本机私钥绝对路径或导入的私钥正文、可选口令与备注，列表显示来源、可用状态及引用主机。主机表单提供受管密钥下拉框与自定义路径，旧的手填路径自动匹配；显式选择后由宿主侧解析密钥材料，不向浏览器回读口令或私钥正文。路径型密钥只读取文件元数据，导入正文加密保存 |
| 配置导入 | 一键解析标准 `~/.ssh/config`（Host/HostName/User/Port/IdentityFile/IdentityAgent/ForwardAgent/ProxyJump/ProxyCommand、`Include` 文件、无 HostName 的块）；`ForwardAgent yes|true|on` 导入为启用，`no|false|off` 或没有该指令导入为关闭；被跳过的块逐条列出原因（通配符 pattern、别名已存在、Match 条件块、字段不合法） |
| 持久连接池 | 每台主机复用长连接（对应 ssh-skill 的守护进程），空闲 30 分钟自动断开，断线自动重连（最多 3 次） |
| Agent 转发 | 按主机选择性启用（`ssh -A`）：主机表单提供「启用 Agent 转发」勾选框，主机列表为已启用的主机显示「Agent 转发」标记；`ssh_list` 输出带 `forwardAgent`，渲染表格中对应一列。转发的本地端点依次取主机配置的 agent 路径、`SSH_AUTH_SOCK`、Windows 上的原生 OpenSSH 命名管道（`\\.\pipe\openssh-ssh-agent`）；三者都拿不到时连接直接报错，不会静默地不转发。服务端拒绝该请求（`AllowAgentForwarding no`）时原样呈现服务端错误，绝不静默降级为未转发的会话。关闭时不写入配置文件 |
| 命令执行 | exec 带超时（默认 60s），stdout/stderr 分离，引擎捕获上限保护（2MB）；agent 工具对超长输出按阈值尾保留截断并返回宿主本机 overflow 文件指针 |
| Web 终端 | xterm.js + WebSocket PTY 终端，自适应尺寸，实时输出；面板内可开多个终端标签，每个标签各自持有一个 Host PTY——可切换、可单独关闭、可对同一主机开多个标签，「+」按工具栏当前主机新开一个标签 |
| 文件传输 | SFTP 上传（浏览器选文件，NDJSON 进度流）、下载（进度条 + 浏览器保存）；远程目录浏览 |
| 端口转发 | 本地端口转发隧道（仅监听 127.0.0.1），访问远程数据库 / 内网服务，支持列表 / 停止 |
| 集群执行 | 一条命令并发跑多台主机（按别名 / 环境 / 标签过滤，默认并发 8） |
| Agent 工具 | `ssh_list` / `ssh_exec` / `ssh_upload` / `ssh_download` / `ssh_tunnel` / `ssh_cluster`，GUI 与 Agent 共享同一份主机配置 |

面板在首次打开时加载内容。关闭后重新打开会保留选中的页签、表单草稿与全部终端标签。不在前台的终端标签仍由 Host 保活：视图只做 detach，切回该标签时按 session id 重新 attach，并把 Host 的滚动缓冲回放进同一个 xterm。远端 shell 退出后标签与最后一屏内容保留、不会消失；关闭后台标签只在 Host 确认关闭后才移除标签，关闭帧送不到 Host 时标签保留并给出提示。隧道列表仅在隧道页签、面板和浏览器页面都可见时每五秒刷新；隐藏时暂停自动查询，恢复可见时立即刷新，慢查询期间不叠加请求。端口转发本身继续在 Host 中运行。

## 跨插件服务

宿主半区发布一个 cordis 服务 `dshSsh`（`DSH_SSH_API_VERSION = 1`），同一 DSH 宿主进程内的其他插件因此可以直接复用本插件的主机清单与连接池，而不必自建一套：`hosts.list()`、`hosts.find(alias)`、`exec(alias, command, { timeoutMs, signal })`、`openChannel(alias, command, { signal })`、`upload(alias, localPath, remotePath)`、`download(alias, remotePath, localPath)`。消费方用 `ctx.inject(['dshSsh'], ...)` 注入，并从 `src/service.ts` 同形重述类型；它不 import 本包。

该服务面是面板、Web 终端与 `ssh_*` 工具所共用引擎的薄转发，因此消费方与它们共享同一份池化连接、同一个连接上限与同一份主机配置。它自身不持有 PTY、状态与门禁：`openChannel` 交出共享连接池上一条长驻远端 stdio 命令，供交互式行协议（ACP、Claude stream-json、Codex app-server）使用，行协议、超时与进程回收由调用方负责。打开超时（15 秒）或 signal abort 时即使远端不回关闭帧也会本地关闭并释放在途池槽位，不关闭共享 TCP 连接；四个 `on*` 订阅返回可选退订函数（类型为 `void | (() => void)` 以保持兼容）。不提供终端（PTY）、隧道、集群或目录成员：消费方需要回放的日志是远端的文件，由它按字节偏移经 `exec` 读取。

服务只在总开关打开期间发布，并随插件一同撤走：关闭开关或卸载插件都会卸载每个依赖方的 inject 作用域，用户关掉的插件不会留下仍在操作主机的消费方。

远程 Hero 的外部 CLI Harness 通过消费 `dsh-agents` 发布的宿主内部服务 `agentsHarnessNative`（`apiVersion: 1`）实现，本包不 import `dsh-agents` 的源码，而是按服务名同形重述接口；`dsh-ssh` 负责主机别名与准入校验并投影非机密目录字段，`dsh-agents` 负责校验并执行 SSH 持久 Harness 会话。

## 安全模型

- `/api/dsh-ssh/*` 与终端 upgrade 优先采用宿主 `connection` 服务的准入判定（已认证 / trusted-host 反向代理），否则沿用严格的 loopback + 同源校验。远程访问必须配置宿主自己的 `--trusted-host`；转发头本身绝不构成放行依据，宿主拒绝或无法裁决时原回环围栏保持不变。
- 远端会话宿主桥只在 `$DSH_HOME/dsh-ssh-host-turn.sock` 创建 0600 权限的 Unix 套接字，仅同一系统用户的本地进程可连接；它只把提示交给宿主自己的 SessionController，不监听网络，也不向网络暴露额外端口；Windows 宿主与未运行该桥的主机回退到 `sdk-preset` 运行，其 `$DSH_HOME/dsh-ssh-turns/` 下的暂存目录权限为 0700、文件为 0600，回合结束后保留 30 分钟、最长 24 小时自动清理。
- 远程项目文件读取与保存（`GET/POST /api/dsh-ssh/projects/file`）以 `realpath` 校验目标并拒绝会话工作目录之外的路径，文本上限 1 MB；`GET /api/dsh-ssh/projects/git` 只在会话目录执行只读 git status/diff；`POST /api/dsh-ssh/projects/side` 只请求所属远端宿主桥 fork 一个侧边会话并返回会话 id。三条路由与其他远程项目路由共用同一 connection/回环围栏。
- 密码、密钥口令与导入的私钥正文在写入 `~/.dsh/dsh-ssh.json` 前用 AES-256-GCM 加密。默认将 32 字节主密钥存放在操作系统钥匙串（Windows 凭据管理器、macOS 钥匙串或 Linux Secret Service），不进入配置文件或日志。配置文件权限仍为 0600、目录 0700。旧版明文存储在首次涉及凭据的读取时原子迁移；迁移或解密失败会中止该操作，既不继续使用明文，也不覆盖原文件。内联导入的私钥正文去掉首尾空白后必须以 `-----BEGIN ... PRIVATE KEY-----` 头起始。
- 没有系统钥匙串的 headless 宿主可在启动 DSH 宿主时显式设置 `DSH_SSH_MASTER_KEY_FALLBACK=file`。只有该精确取值才会把主密钥存入 `$DSH_HOME/dsh-ssh.master-key`，目录权限为 0700、文件权限为 0600，并通过临时文件原子 rename 写入。坏密钥内容与文件 IO 错误会报告文件后端错误。该模式依靠文件系统归属与宿主访问控制而非 OS 钥匙串保护根密钥，必须妥善保护 `$DSH_HOME` 与宿主上的同用户访问边界。
- 不含机密的清单读取（`ssh_list`、主机面板、`dshSsh.hosts.*`、受管密钥列表与集群目标筛选）只解析落盘的公开字段，不打开钥匙串、不解密凭据，也不迁移旧版存储，因此在没有 Secret Service 的 headless 宿主上仍可读取主机元数据。未显式启用文件模式时，Linux 构建在凭据路径上强制使用 Secret Service，而不是重启后失效的内核 keyutils。钥匙串不可用或已锁定时，涉及凭据的读写会明确失败；钥匙串失败绝不自动改用文件存储，已有密文时插件也绝不生成替代主密钥。在系统钥匙串与文件模式之间切换不会迁移或改写既有密文，使用另一后端加密的凭据需要重新录入。
- ssh-agent 认证仅保存 agent socket 路径（或 `pageant` 特殊值），不读取也不保存任何私钥材料。空的 agent 路径不是机密，任何时候都会提交：它表示自动检测（`SSH_AUTH_SOCK`，Windows 上再退到原生 OpenSSH 命名管道），因此把主机改成 SSH Agent 后即使路径留空也会生效。
- Agent 转发是按主机选择性启用的能力，默认关闭。启用 `forwardAgent` 后，该主机上的每个 exec 与 PTY 会话都会向服务端请求 `auth-agent-req@openssh.com`，这意味着远端主机可以用你本机的密钥以这台机器的身份完成认证。只为你信任的主机启用，并记住这类主机上的每个会话都能使用被转发的 agent。本地端点（主机配置的 agent 路径、`SSH_AUTH_SOCK`、Windows 上的原生 OpenSSH 命名管道）解析不出来时连接直接失败，而不是什么都不转发；服务端拒绝该请求时，其错误原样呈现。
- 隧道只监听 `127.0.0.1`。
- 删除主机或修改其连接字段（host / port / user / auth / proxyJump / proxyCommand / forwardAgent）会立即断开该别名的池化连接与隧道，后续操作按新配置重新建连，不会复用旧凭据的已认证连接。
- 隧道背后的 SSH 连接一旦断开，隧道会自行退役：本地端口不再接受连接，隧道从列表中消失；断开期间到达的连接被直接关闭且没有流量，不会打断宿主进程。
- `proxyCommand` 是一条由 DSH 宿主进程以其自身权限执行的 shell 命令——与 `ssh(1)` 执行 `~/.ssh/config` 里同一行的信任模型一致。它只能来自用户自己的 0600 配置文件：Agent 无法创建或修改主机，`ssh_list` 只报告该主机是否配置了 ProxyCommand，不返回命令原文。主机地址在 trim 后以 `-` 开头会在新建和修改时一律拒绝，避免经 `%h` 展开注入命令行选项。
- Agent 使用工具前，主机需先在 GUI 中配置（或从 ~/.ssh/config 导入）。
- `ssh_upload` / `ssh_download` 以宿主进程权限直接读写本机任意路径（不经 bash 沙箱）——与 ssh-skill 的宿主本地路径语义一致，注意该权限面。
- Agent 传输工具只在本机与远程 SSH 主机之间移动文件；本机文件的读写一律使用本地文件工具（read / write / edit / bash），不要使用 `ssh_*` 工具。
- 远程执行宿主声明（DSH 0.3.0-rc.2+）：`ssh_list` 声明 `host: 'independent'`，`ssh_exec` 与 `ssh_cluster` 声明 `host: 'explicit'`（始终按调用方指定的 SSH 别名路由）；`ssh_upload`、`ssh_download` 与 `ssh_tunnel` 刻意不声明 `host`（保持仅本机可用），避免绑定到远程执行宿主的会话把宿主本机的 `localPath` 或 `127.0.0.1` 端口与远端主机混淆。
- exec / cluster 的 agent 工具输出**不脱敏**（命令如 `env` 可能把远端环境中的密钥带回对话记录）。agent `ssh_exec` 与 `ssh_cluster` 对每个流超过内联字节预算（默认 64 KiB）的部分做尾保留截断，并把捕获到的完整输出写入 DSH 宿主本机 overflow 文件、返回 `overflowPath`（写入失败则不返回 `overflowPath` 并在文本中说明 overflow 文件不可用；跨插件 `dshSsh.exec` 服务仍原样返回引擎捕获范围内的输出）。
- `dshSsh` 是宿主进程内的服务，不是网络面：装载进本宿主的任何插件都能经它执行远程命令、传输文件，可达范围与 `ssh_*` 工具相同，且没有按消费方的权限分级。它绝不交出凭据材料——`hosts.list()` 与 `hosts.find()` 只返回主机的公开字段，不含密码、口令、私钥路径、agent 路径与 `proxyCommand` 原文。
- 远程 Hero 外部 Harness 路由（`GET /api/dsh-ssh/projects/harness/catalog`、`POST /api/dsh-ssh/projects/harness/options`、`POST /api/dsh-ssh/projects/harness/launch`）声明 `auth: 'anonymous'` 并与其他 `/projects*` 路由一样先经 `allowed(req)`（宿主 `connection` 准入或严格 loopback + 同源）裁决；POST 请求体上限 64 KiB、采用严格键白名单、校验主机别名存在且不以 `-` 开头、`cwd` 为不含换行或 NUL 的绝对 POSIX 路径。`catalog` 只投影适配器公开元数据（id、标签、协议、默认命令名）和已启用配置的公开摘要（id、名称、适配器标签、模型、思考档位、权限模式），绝不返回 `env`、`settings`、`command`、`args` 或 `settingsPath`（其中可能含 API key 或本机私有路径）；`launch` 的 HTTP 请求体也不接受 `command`/`env`/`settings`，启动参数只在宿主侧从已注册适配器或账本中已启用的配置构造。外部 CLI 以 SSH 账户权限在所选远端设备上执行，`permissions: auto`（自动批准）会让 CLI 直接放行工具权限请求，`manual`（手动审批）则把请求停在原生会话里等用户确认。

- **overflow 文件私有且有界。** overflow 文件按需创建，在系统临时目录下的 `0700` 私有目录内以独占 `0600` 权限写入（绝不写入工作区、绝不写入 `$DSH_HOME`，内容也不进入插件日志）。存储按 `toolCallId` 分组索引，只保留最新 3 个分组，超出边界的旧分组整组清理（支持可选 `minClearBytes` 最小回收字节门槛；一次 `ssh_cluster` 的各主机文件同属一组）。`SshEngine.execStream` 另支持可选 `overflow` 选项，在内存缓冲超限时把完整 stdout/stderr 流式落入 spill 文件并返回 `stdoutOverflowPath` / `stderrOverflowPath`；不传该选项时不产生任何落盘写入。插件销毁与进程退出时会删除仍登记的文件。

## 安装

推荐直接安装全家桶聚合包 `@linxin666/dsh-web-all`（一个包装齐全部功能插件与皮肤），或单独安装本插件：

```sh
### 从 npm 安装（推荐）
dsh plugin --profile web add @linxin666/dsh-ssh@latest

### 从仓库安装（开发调试）
git clone https://github.com/zhu1090093659/dsh-web.git
cd dsh-web
pnpm install && pnpm -r build
dsh plugin --profile web add link:$(pwd)/packages/dsh-ssh

```

安装后**重启 `dsh web`**：侧边栏出现「SSH」入口；Agent 提示词中自动出现插件说明。

## 配置

设置面板（插件配置）可开关 `announceToAgent`（是否向 Agent 宣告插件；默认关闭，保持系统提示词干净）与 `enabled`（总开关）。它设置 `terminalFontFamily`（Web 终端字体，留空则按 CSS 链解析：`--dsh-ssh-terminal-font` → 官方 `--ds-font-family-code` token → 内置 monospace 栈）、`showLocalDeviceName`（本机工作区头是否以主机名代替「本机」，单列表视图下本机会话行是否在行内显示主机名，默认关闭；切换对已渲染的行即时生效，无需重载）、`sessionRowMeta`（`both`、`branch`、`device` 或 `none`，默认 `both`）以选择可显示的元数据种类（分支显示在会话行，设备显示在工作区头，单列表视图则在行内；`none` 隐藏全部元数据，切换对已渲染的本地与远程行即时生效，无需重载）、`remoteProjectsAutoRefresh`（页面可见时每 60 秒轮询已明确开启聚合的远程项目设备；默认关闭）、`showSidebarDeviceSelector`（在侧栏「新会话」旁注入设备范围下拉；默认开启，可即时关闭），以及 `connectTimeoutMs`（TCP 连接、SSH 密钥交换与用户认证三个阶段共用的上限，默认 30000 毫秒，允许 1000-600000）。认证较慢的主机（例如 PAM 或 LDAP 位于较远的目录服务后面）应调大 `connectTimeoutMs`：`ssh_exec`、Web 终端、SFTP 传输、隧道与集群执行等所有连接入口都读取该值，而 `ssh_exec` / `ssh_cluster` 的 `timeoutMs` 只约束连接就绪后的远程命令。终端字体写死在 xterm 构造参数里，CSS 无法直接覆盖；要渲染 powerline / Nerd Font 图标，请在此填入对应 Nerd Font 栈（如 `"SauceCodePro Nerd Font", monospace`），修改对已打开的终端即时生效，无需重连；新的 `connectTimeoutMs` 对之后建立的连接生效，池化连接在重连前不受影响。

## 数据

- 主机与受管密钥配置：`~/.dsh/dsh-ssh.json`（版本化 JSON，原子写入；新增首个受管密钥时才增加增量 `keys` 集合）
- 传输暂存：`os.tmpdir()/dsh-ssh-uploads/`（目录 0700，传输中的文件 0600）

## 开发

```sh
pnpm install --filter @linxin666/dsh-ssh...
pnpm --filter @linxin666/dsh-ssh test    # 单测：store + 引擎（内嵌 ssh2 Server + 真实 sshd）
pnpm --filter @linxin666/dsh-ssh build   # tsc 类型 + tsdown 双半区产物
```

## 多设备远程项目聚合

将多台 SSH 设备上的 DSH 项目（Workspace）与会话聚合显示到本机左侧栏：

- **设备选择下拉入口**：经官方 `sidebar.session.action` 槽位在左侧栏新建会话行注入与新会话按钮等高对齐的设备范围按钮（可通过 `showSidebarDeviceSelector` 关闭），并在新建会话 Hero（`conversation.hero.options`）注入仅选择设备的下拉入口。侧栏菜单与新建会话行左右对齐并收在侧栏内，支持「全部设备（本机与已聚合的远程设备）/ 本机 / 指定 SSH 设备」筛选：当前范围以整行底色标识，远程行显示状态点与主机地址（同步中、离线或异常时显示对应状态文案），右侧「聚合」图钉列控制哪些远程设备并入「全部设备」，「刷新远程项目 / 添加远程项目 / 管理 SSH 设备」固定在底部（在提供 `sidebar.workspaces.header.action` 槽位的宿主上「添加远程项目」改由工作区头按钮承载，底栏不再重复显示该项），设备较多时仅上方列表滚动。所选设备驱动 Hero 的工作区选择器列出该设备的远程项目（支持搜索与添加远程项目）而不是本机工作区；选中项目后停留在首页并记录待选远程工作区，Hero 输入框的 Enter 或发送按钮会经官方 `SessionInput` 草稿门面（`setDraft` 与 `removeAttachment`，不访问 Lexical 私有字段）清理本地草稿并在该项目的远程草稿会话中发送消息，设备下拉菜单本身不列项目。远程模型、权限与预设控件仅在主独立 Hero 处于 hero 阶段时遮蔽官方席位，且只在主 Hero 作用域内渲染（`conversation.hero.frame`），不影响嵌入式侧边对话或非 Hero 输入区控件。
- **先授权再同步与本机隐藏项目**：只有用户为某台设备开启「左侧聚合」或明确点击同步，才会通过 SSH 读取该设备；记住或切换设备、恢复设备筛选、打开应用或返回标签页都不会同步未聚合设备。SSH 面板与设备菜单显示同步状态并提供「取消同步」，取消会中止在途传输且不留下设备错误。SSH「远程项目」页签中的每个项目都有移除按钮：自动发现的项目写入 `~/.dsh/dsh-ssh-projects.json` 中该设备的本机 `ignoredProjects` 列表，在刷新、缓存重载与重连后都从同步结果及侧栏投影中隐藏，并可在「已隐藏的项目」中恢复显示；远端 DSH 的文件与工作区不会被修改。移除手动固定的项目只删除该本机固定项。
- **工作区头「添加远程项目」按钮（`sidebar.workspaces.header.action`）**：宿主声明该槽位时，本插件经 `slots.inject` 注册一个「添加远程项目」图标按钮（官方 `Button` + 16px 图标 + `Tooltip`，`side="bottom"`、`delayMs={500}`、`portal`；官方目录交互 `busy` 或尚无 SSH 设备时禁用），点击打开既有的 body portal「添加远程项目」对话框（浏览目标设备目录后固定为侧栏远程项目，与既有 DOM 侧栏工作区列表共用渲染）。远端目录不会传给槽位的 `addWorkspace(path)`（该回调只收本机绝对目录），避免把远程路径误登记为本机工作区或跳过区域 busy/错误对话框。设备范围筛选（全部/本机/单台设备）、全量同步、管理 SSH 设备与逐台聚合图钉属于设备过滤与设备管理，仍留在 `sidebar.session.action` 设备菜单中。槽位未声明（如旧版宿主）、被撤回或注册抛错时自动保留原底栏入口；`sidebar.session.action`、`conversation.hero.options` 与侧栏远程项目树保持可用。
- **会话目录与执行宿主目录（`workingDirectory` / `workingDirectoryHost` 投影）**：远端会话分页解析按官方 `working-directory` 投影口径维护 `workingDirectory`（初始为 `header.cwd`，仅 `workspace-root/change` 更新；已废弃的 `working-directory/change` 只影响兼容 `cwd` 字段）与 `workingDirectoryHost`（`{ id, cwd } | null`，事件未带 `host` 即清回 `null` 本机选择），并随增量项目器的尾部回滚一并正确还原。回退会话视图的会话面板（`SessionPanel`）环境目录行显示本地工作目录（优先 `workingDirectory`，回退页 `cwd` / 现有路径），当 `workingDirectoryHost` 非空时额外显示一行执行宿主（`host.id` 与执行目录 `host.cwd`）；文件浏览器根目录与文件读写、Git 的工作目录继续使用本地工作目录（保持 host 端 realpath 包含校验根不变），Markdown 相对图片与产物路径按工具执行目录（选中宿主时为其 `host.cwd`，否则本地目录）解析。本机会话侧栏分支查询同样优先 `workingDirectory` 投影（先全量投影值再摘要 `projectionValues`），缺失时回退会话行 `cwd`。会话回合下发帧的 `cwd` 与既有执行目录安全边界不变。
- **统一工作区列表**：读取远端 `workspace.json` 与 `session_projcache`，把远程项目直接排进左侧栏「工作区」列表（与本地工作区共用同一套工作区行、会话行、展开与选中样式，不设单独分区），并跟随官方的分组方式（按工作区 / 按工作区树 / 单列表）、排序方式（手动排序 / 最近更新）与归档筛选（隐藏已归档 / 全部对话 / 仅显示已归档）；在单列表视图使用最近更新排序时，本机与各可见设备的会话按更新时间全局混排；子智能体与 side 会话不作为侧边栏行出现。开启 `remoteProjectsAutoRefresh` 后，列表在页面可见期间每 60 秒刷新，并在远端分配新会话 id 后立即同步；关闭时只有明确刷新、开启聚合或在远程会话内操作才会触发同步。同时支持通过 SFTP 手动添加远程项目目录。
- **会话行元数据与工作区设备**：可显示的种类为当前 Git 分支与设备；`sessionRowMeta` 筛选出现的种类。按工作区分组时会话行保持单行、只带分支，设备移到每个工作区头的右侧：远程工作区头显示状态点与 SSH 主机别名（悬停提示 `user@host` 与状态），本机工作区头在列表混有远程工作区时显示「本机」（开启 `showLocalDeviceName` 时始终显示主机名）。单列表视图没有工作区头，远程行与已开启主机名的本机行在行内标出设备。`none` 省略全部元数据。所有主题下元数据都留在标题同一行：作为标题后的可收缩省略项，本机行最多占行宽 38%，远程行与工作区头最多占 40%，不使用绝对定位或固定行高；远程行同样采用 28px 的单行布局。标题保留 `min(50%, 112px)` 的宽度下限，空间不足时先收缩并省略元数据，长分支不会把会话标题压到只剩一两个字。分支只读解析 `.git/HEAD`（本机 Host 与远端 node 脚本，不执行 git 或 shell），设备名取 SSH 主机别名，经 `POST /api/dsh-ssh/projects/session-meta` 按设备批量获取。
- **远程会话设备标签**：镜像远程会话的原生对话头部（`conversation.session.header.actions`）显示所属设备与状态点；点开菜单可查看 `user@host`、平台与状态，并打开该设备的终端、强制刷新该设备或进入 SSH 设备管理。
- **远程 Hero 外部 CLI Harness**：远程设备 Hero 的预设下拉（遮蔽 `conversation.hero.agentPreset` 的官方槽位）在原有 DSH 预设之下提供 `Harness` 分组——列出与「智能体 → Harness」一致的已注册持久流式适配器（Claude Code、Codex、Antigravity、Kimi Code 等）以及已启用的保存配置。选中后模型下拉经 `POST /api/dsh-ssh/projects/harness/options` 从所选远端设备探测该 CLI 的模型、思考档位与 ACP 会话模式（默认使用模型不强制钉住）；权限下拉提供「自动批准 / 手动审批」（对应 Harness 的 `auto`/`manual`）。发送时 `POST /api/dsh-ssh/projects/harness/launch` 经 `agentsHarnessNative` 以所选远端项目的绝对路径为工作目录、所选设备为 `sshHost` 打开持久 SSH CLI 会话并投递首条提示，由 `dsh-agents` 的 `NativeAgentMirror` 投影为本机原生 live Session（追问、停止、流式与工具卡、权限审批卡以及会话内模型切换都复用 `dsh-agents` 原生镜像桥）。该会话的 id 不加入 `dsh-ssh` 的 `mirrorSessionIds`（因此 `mirror-prompt` 与远端会话动作拦截都不碰它），在侧边栏作为本机会话出现，对话头部显示所属 SSH 设备标签；切回 DSH 预设会恢复此前的 DSH 模型与预设选择。跨主机复用保存配置时只在同一 `sshHost` 保留其绝对 `command`、`settingsPath`、`appDataDir` 与 `env.PATH`，跨主机仅继承裸命令名与非路径环境变量（详见 `dsh-agents` README）。Hero 同时只进行一个 Harness 启动（在途期间重复提交被拦截）；启动未完成时切换设备、工作区、DSH 预设或 Harness 会让该次启动失效，晚到的结果只登记设备映射并释放启动槽位，绝不清草稿、不抢导航、不覆盖新状态；正常完成后也仅当输入框内容仍是已提交的原文时才清空。前置条件：本机已启用 `dsh-agents` 与对应适配器子插件、`dsh-ssh` 提供 `openChannel`；远端机器需具备 POSIX `/bin/sh`、可用 SSH 与已安装登录的对应 CLI（不要求远端安装 DSH）。
- **添加远程项目对话框**：打开即进入目标设备的主目录，可用面包屑（含主目录按钮）、回车即浏览的路径栏与文件夹列表浏览（隐藏文件夹需手动显示），底部显示当前选中的路径与添加按钮，离线设备会被标注，已是该设备项目的路径会被拦截。
- **原生会话镜像与回退视图**：打开或新建远程会话时，宿主把远端父会话与子智能体会话日志镜像成本机 live Session（官方 `sessionData`/`sessions` 服务），交由本机原生对话、会话面板（环境、子智能体、后台任务、用量）与子智能体线程渲染；镜像会话行在侧边栏隐藏，原生输入框的文本发送、停止与子智能体续聊会转给远端宿主（新建会话使用同一 id 在远端创建），运行状态以 `api-session/status` 同步。普通父镜像还支持图片提示词。这些底层服务拦截注册在与 dsh-agents Harness 镜像等其它客户端插件共用的 method-interceptors 协作链上（链状态挂在服务对象实例，HMR 与多实例不重挂覆盖），非镜像 id 一律原样放行。原生附件读取从所属远端获取字节，镜像 headless 回合只在远端接受提示词后报告接收成功。镜像解码 JSONL 落盘的 `sourceEventSeqs` 区间编码，初始读取与增量轮询一致跳过可忽略插件记录，每批事件经官方批量提交成功后才推进 `fileVersion` 游标；不同设备上相同远端 id 的既有会话镜像会分配互不冲突且持久化的本地 id 并经 `mirrorTargets` 下发映射（已持久化的旧映射保留原本地 id）。子智能体线程经本地镜像子会话 id 打开（子会话先预镜像，非 external 的 `subagent/catalog` 事件在 `session.append` 前把 `childId` 改写为本地子镜像 id，因此官方 `subagentCatalog` 投影、变更监听与缓存状态原生解析本地 id，不补丁 `sessionProjections`）；当本机镜像会话被永久删除（`workspace/session-deleted` 或 `api-session/removed`）时，其登记表项、别名/远端映射及本地子映射会从 `$DSH_HOME/dsh-ssh-mirrors.json` 清理并脱离本机 live 会话，普通 release、session-stop 或插件 dispose 不清除持久化登记表（绝不删除远端数据），模型选择器加载镜像的模型选择；切换模型经 `/projects/mirror/model` 与远端 host-turn 的 `select-model` 操作转给远端宿主自身的控制器执行，不会在本机拉起 Agent（要求远端 `dsh-ssh` 支持 `select-model` 且宿主桥套接字可达，否则以保留原始错误码的错误提示呈现失败）。镜像会话不再在本机执行面向本地路径的 Forge Git 环境探测，环境卡片不会因远端路径在本机不存在而误报停止更新。镜像路由不可用或使用右侧边栏侧边对话时，回退到本机风格自绘视图：顶部标题/设备标签与会话面板（环境、变更文件、用量、活动），按轮组织的可折叠过程组，每轮页脚提供复制、用量明细与时间，上下文注入行、子智能体与团队消息的触发通知行、重试/指令/回合失败提示，并在实时回合中去重乐观回显。
- **远程会话行操作与本机对齐**：远程会话行 hover 显示与本机一致的「…」菜单、归档/取消归档与置顶/取消置顶快捷按钮，支持右键与键盘菜单键（ContextMenu / Shift+F10）打开同一菜单、双击标题重命名，静止态显示置顶 pin 标识与未读/出错/运行状态点，当前在主视图打开的镜像远程会话对应行高亮；已归档行点击不打开并提示先取消归档（与本地一致，仍可通过归档筛选或菜单恢复）。菜单走官方共享 `contextMenus` 弹层，依次提供置顶会话、重命名、标为未读/标为已读、分叉会话、复制 Session ID、归档会话/取消归档，复用官方图标与 `commandId` 快捷键角标（如 ⌘⇧U、⌘⇧F、⌘⌥G、⌘⌥A），复制的是远端会话 id；分叉在远端创建普通可见会话（不是 `origin: 'side'`）并沿用本地标题递增规则，菜单触发后不跳走。
- **会话操作落到远端宿主**：所有菜单、行内按钮与快捷键动作都针对远端 `(alias, sessionId)` 而非本机镜像 id。优先经远端 `$DSH_HOME/dsh-ssh-host-turn.sock` 桥（操作码 `session-action` / `list-reading`，HTTP 入口 `POST /api/dsh-ssh/projects/session-action`，准入围栏与既有 `/projects*` 路由一致）调用远端宿主自己的 `sessionController.rename/fork`、`workspaceController`（或 `workspaceRegistry`）与 `sessionStatus.mark`：重命名写入远端 `session/title` 并即时同步本地镜像标题，未读/置顶/归档等结果立即回填设备快照，并通过增量同步收敛。打开镜像会话时，本机官方快捷键 `session.rename`、`session.toggleRead`、`session.fork`、`session.archive` 通过仅针对镜像 id 的底层服务拦截转到远端（本地会话 id 原样放行），因此确认对话框、快捷键触发与未读阅读确认（`acknowledge`）与本地一致；归档被拒（`workspace/session-active`）时弹出「停止并归档」确认框并展示进行中活动，归档/停止并归档后的通知提供「撤销」。
- **远程右侧边栏**：原生风格引导页（文件、侧边对话、Git、线索收集、任务管理、更多）由远程项目数据驱动：目录树浏览与远程文件预览/保存、在所属远端宿主 fork 的侧边对话、只读 Git 状态/差异、上下文注入与引用文件线索、会话待办计划。
- **高稳定、高效率会话内容回传**：优先在远端投影过滤并 gzip 压缩传输，支持尾部窗口分页（`beforeSeq`）、基于 `fileVersion` 与 `afterSeq` 的增量拉取、本地有界 LRU 缓存、单飞去重（single-flight）、多设备有界并发同步与按主机指数退避熔断；远端不支持 zstd 时自动回退为压缩字节流由本机 Host 解压投影。远端内嵌投影与本地解析共用同一份解析器源码（构建期转译为 ES2018 注入远端脚本，消除双写漂移），并在常驻解析缓存中对纯追加日志复用增量投影器只处理尾部新增行。
- **常驻远端 worker**：每台主机复用一条 SSH exec 通道运行小型常驻 Node worker（脚本按内容哈希以 0600 文件缓存在远端 `$DSH_HOME` 下，本宿主进程安装过该哈希后重连只需一次通道打开、零脚本上传；未命中或校验失败回落到私有临时文件上传并在退出时自删，回落时顺手安装缓存），缓存会话头、项目缓存 JSON 与同版本会话投影，并用递归 `fs.watch` 变更代次加 30 秒 TTL 短路无变化的项目探测；worker 启动或请求失败时回退到一次性 stdin 脚本路径，删除或修改主机会话配置以及插件卸载时会关闭 worker 通道。
- **冷启动探测缓存**：每次完整索引探测后，远端在 `$DSH_HOME/dsh-ssh-index-cache-v1.json` 保留一份不含机密的有界快照（0600、原子 rename、按 UTF-8 字节最多 1 MiB，超限时清除旧文件；快照自身 mtime 写入时回拨 2 秒），并写入记录精确扫描开始时间与 mtime 的伴随 `.stamp` 文件。没有存活的常驻 worker 时，插件先跑一条 POSIX shell 戳检查（用 `find -H` 跟随符号链接、对照 `.stamp` 检查 mtime 与 ctime，覆盖 sessions、storages、profiles、settings 文件、宿主回合套接字与解析出的 `dsh` 二进制），无变化就直接用快照作答；快照或 `.stamp` 过期、缺失（旧版无 `.stamp` 缓存判 miss 重建一次）时回退到 worker 或一次性 node 脚本探测并重写缓存。强制刷新与 Windows 远端跳过 shell 检查；DSH 安装目录自带 preset 文件（在 `$DSH_HOME` 之外）的变化在下一次完整探测时才生效，不由戳检查覆盖。
- **实时流式续聊与新建会话**：远端 DSH 宿主运行时，经受门控的 WebSocket 通道（`/api/dsh-ssh/projects/stream`）把输入交给该宿主自己的会话控制器（经 `$DSH_HOME/dsh-ssh-host-turn.sock` Unix 套接字），会话状态与该宿主界面一致，并支持运行中输入、排队发送与插话发送（Cmd/Ctrl+Enter）；宿主未运行时回退到远端 `dsh --profile sdk-preset`（经官方 SDK stdio JSON-RPC 驱动），原生按会话日志挂载会话记录的预设（在本机已安装 `dsh-liangshen` 时注入其预设声明，并按其 `engines.dsh` 范围选择满足的 `dsh` 二进制，例如 macOS 上官方桌面应用内置的 CLI），继承 `profiles/headless/cordis.patch.yml` 中的模型与 MCP 宿主补丁，把附件图片作为原生图片内容块发送，实时回传增量文本、思考过程与工具调用并支持随时点击停止取消；回退回合在远端以独立会话（detached）方式运行并把事件写入 `$DSH_HOME/dsh-ssh-turns/<runId>/`（目录 0700、文件 0600），本地 SSH 只作跟随器——关闭浏览器页面/WebSocket、插件热重载或重启本机 DSH 宿主只会脱离本地观察，不会杀掉远端正在运行的 agent、子代理与后台任务状态，显式点击停止才会终止远端回合，本机重启后也会根据远端存活回合恢复运行态显示（在 runner 写出 `status.json` 前按会话取消会落盘一次性取消标记并在启动时消费、以 exit 130 退出，且判活与取消信号在记录了启动标识时核对进程启动签名，不误杀复用 PID 的无关进程）；若回合在产出内容前失败，原文与图片会回填供重试，同时错误原因保留在输入框上方的可关闭提示条中，不会被后台快照刷新清掉；输入框可粘贴 PNG / JPEG / WebP / GIF 图片随消息发送（单张不超过 15 MB、每次最多 6 张、合计不超过 30 MB），输入 `/` 的候选菜单同时列出远端主机的用户可调用 Skill（项目与用户技能目录）；远端时间线把注入的系统上下文折叠为上下文行，工具摘要与展开输入显示文件路径或实际命令而不是原始 JSON。
- **配置与热启动缓存**：非机密聚合配置存 `~/.dsh/dsh-ssh-projects.json`（0600），热启动元数据快照存 `~/.dsh/dsh-ssh-projects-cache.json`（0600），不落盘任何凭据或完整对话正文。

## 已知限制

- 修改或删除受管密钥只改变受管记录，绝不改写或删除既有主机的密钥材料、导入正文与私钥文件；确认框列出全部引用主机，路径不再匹配的主机保留为自定义路径。
- 上传的远程目标路径必须是绝对路径（相对路径会被拒绝）。
- 下载暂不支持整个目录（逐文件下载）；上传支持目录递归（walk 本地目录后以最多 4 路文件并发传输并复用去重建目录 Promise；单次传输的 SFTP 块并发默认 64、归一限制在 1..256，每路传输在途块缓冲上限约 2 MiB）。
- exec 断线自动重连（最多 3 次）可能重复执行非幂等命令——长命令注意副作用。
- 跳板机 ProxyJump 的每一跳可以是本插件已配置的主机别名，也可以是 OpenSSH 的 `[user@]host[:port]` 地址（端口仅接受纯十进制数字 `1..65535`）；地址形式的跳板没有自己的凭据，复用目标主机的认证（跳板需要独立凭据时请单独配置主机）。
- 同一台主机不能同时配置 `proxyCommand` 与 `proxyJump`（OpenSSH 按「配置中先出现者生效」解析，而存储条目没有先后顺序，因此直接报错），且链式跳板中只有第一跳可以声明 ProxyCommand。
- ProxyCommand 由用户 shell 执行，因此继承 DSH 进程的 `PATH` 与环境变量。Windows 上只杀 shell、不带进程组，它拉起的客户端进程可能比传输层存活更久。
- ssh_config 导入会展开 `Include`（glob、`~`、多路径、相对配置目录），但不支持环境变量与 `%` token；`Host a b` 这类多 pattern 行仍只导入第一个 pattern。
- 断点续传（resume）暂未实现。
- Agent 工具的传输为宿主机器本地路径（与 ssh-skill 相同的语义）。
- 多设备远程项目聚合要求远端主机具备 POSIX `/bin/sh` 与可用的 `node` 运行时（位于 `PATH` 或 nvm/fnm/volta/Homebrew 常见路径），并读取 JSONL 会话日志（`session.v*.jsonl` / `.jsonl.zstd`）；暂不支持仅启用 SQLite 会话存储（`sessions.sqlite`）的远端或 Windows OpenSSH 主机。
- 远程会话的重命名、分叉、标为未读/已读与运行中阅读确认要求目标远端机器也安装支持 `session-action` / `list-reading` 操作码的 `dsh-ssh` 版本并重启其 DSH 宿主（运行中的宿主桥才挂载新操作码）；旧版远端桥会返回明确的不支持错误而不会误改本机镜像会话。仅当远端宿主桥套接字不可达（快照已标记 `hostTurnAvailable === false` 或实际请求报 `ssh/host-turn-unavailable`，例如远端宿主未运行时）时，置顶/取消置顶/归档/取消归档才回退到远端 `$DSH_HOME/storages/workspace.json` 对应数组的 0600 原子更新；桥可达但返回业务错误（如 `workspace/session-active`）时绝不走离线写绕过保护。未读状态存于远端 `sessionStatus` 内存服务、随项目同步刷新，本插件不把未读记录落盘到聚合配置。
- 在没有可用系统钥匙串且未显式启用文件模式的宿主上，清单读取仍然可用。需要保留或加密凭据材料的写入仍会失败关闭；不含凭据的写入可以成功，但该状态下插件不会改写旧版明文存储。切换主密钥后端后，需要重新录入由原后端加密的凭据。
- 远程 Hero 的 CLI Harness 会话目前仅支持文本输入（携带图片附件时拒绝发送并保留草稿），不做协议级会话恢复（CLI 进程被回收或重开后不携带既往对话上下文，本机历史日志保留）；远端为 Windows OpenSSH 时不支持（SSH Harness 会话依赖 POSIX `sh` 脚本与进程组信号）。

## 数据遥测

浏览器半区每个 UTC 日向 dsh-market.com 发送一次匿名安装心跳：仅含一个 localStorage 随机 ID 与本包名，无其他数据。服务端只存储该 ID 的加盐哈希，不存 IP，且只暴露聚合计数。完整契约见 [docs/telemetry.md](../../docs/telemetry.md)。
