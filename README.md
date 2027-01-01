# dsh-web · DeepSeek Harness (DSH) Web GUI 插件与主题全家桶

中文 | [English](README.en.md)

面向 DeepSeek Harness（DSH）Web GUI 与官方桌面客户端的开源插件生态。所有扩展经官方 Cordis bundle 与 profile 机制挂载，无需修改 DSH 源码，也不要求宿主从源码运行。

<p align="center">
  <img src="docs/dsh-web-banner.zh.jpg" alt="dsh-web 主题横幅 — DeepSeek Harness (DSH) Web GUI 插件生态与一切皆插件理念，展示创意工坊、任务看板、移动端远程与主题入口" width="100%">
</p>

<p align="center">
  <img src="https://img.shields.io/github/v/release/zhu1090093659/dsh-web?style=flat-square" alt="Version">
  &nbsp;
  <img src="https://img.shields.io/github/stars/zhu1090093659/dsh-web?style=flat-square" alt="Stars">
  &nbsp;
  <img src="https://img.shields.io/github/forks/zhu1090093659/dsh-web?style=flat-square" alt="Forks">
  &nbsp;
  <a href="https://www.npmjs.com/package/@linxin666/dsh-web-all"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fdsh-market.com%2Fapi%2Fnpm-badge%2Fversion&style=flat-square&label=npm" alt="npm"></a>
  &nbsp;
  <a href="https://www.npmjs.com/package/@linxin666/dsh-web-all"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fdsh-market.com%2Fapi%2Fnpm-badge%2Ftotal&style=flat-square" alt="downloads"></a>
  &nbsp;
  <a href="https://dshfind.com/zh/plugins/zhu1090093659/dsh-web?ref=badge"><img src="https://dshfind.com/api/badge/zhu1090093659/dsh-web?metric=downloads&amp;lang=zh" alt="dshfind"></a>
  &nbsp;
  <a href="https://dsh-market.com"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fdsh-market.com%2Fapi%2Ftelemetry%2Fbadge%2Fusers&style=flat-square&label=users" alt="users"></a>
  &nbsp;
  <a href="https://www.npmjs.com/package/@deepseek-ai/dsh"><img src="https://img.shields.io/badge/DSH-%3E%3D0.4.1--alpha.2-4c6ef5?style=flat-square&amp;labelColor=454a54" alt="DSH"></a>
  &nbsp;
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="License">
</p>

<p align="center">
  <strong>DeepSeek Harness（DSH）Web 插件生态 · 模块化智能体协同与自动化工作台</strong><br>
  <em>任务看板 · 梁神模式 · 智能体小队 · 实时浏览器视图 · 手机 App 远程 · SSH 运维 · 费用统计 · 皮肤与桌宠</em>
</p>

<div align="center">

[赞助商](#赞助商) · [是什么](#是什么) · [官方桌面客户端](#官方桌面客户端) · [创意工坊](#创意工坊dsh-marketcom) · [功能插件](#功能插件) · [皮肤与桌宠](#皮肤与桌面宠物skins-and-desktop-pets) · [快速上手](#快速上手) · [兼容性与运行环境](#兼容性与运行环境) · [常见问题](#常见问题) · [已知限制](#已知限制) · [社区](#社区) · [商务合作](#商务合作) · [文档](#文档) · [参与贡献](#参与贡献)

</div>

## 赞助商

<p align="center">
  <a href="https://modelgo.ai/?utm_source=dsh-web&amp;utm_medium=sponsorship&amp;utm_content=readme&amp;campaign_id=dsh-web&amp;ad_group_id=readme">
    <img src="docs/sponsors/modelgo-banner.zh.png" alt="ModelGo 赞助横幅：一个 API Key，畅用全球好模型" width="100%">
  </a>
</p>

[ModelGo](https://modelgo.ai/?utm_source=dsh-web&utm_medium=sponsorship&utm_content=readme&campaign_id=dsh-web&ad_group_id=readme) 是一站式 AI 模型聚合平台，一个 API Key 即可调用 Claude、GPT、Gemini、DeepSeek 等热门模型和图片、语音、视频最新多模态模型。兼容 OpenAI 和 Anthropic 协议，无缝接入 Claude Code、Codex、Cursor 等工具。服务可用性 99.99%，并提供 7×24 小时技术支持。调用费用逐笔可查，提供可视化看板，支持预算与消费上限管理。

**[注册](https://modelgo.ai/?utm_source=dsh-web&utm_medium=sponsorship&utm_content=readme&campaign_id=dsh-web&ad_group_id=readme)即享 5 折 DeepSeek V4.1 Flash 1214 最新版，首次充值最高还可享 25 美元奖励。**

---

## 是什么

dsh-web 将 DeepSeek Harness Web GUI 与官方桌面客户端扩展为一套模块化工作台。仓内功能插件负责智能体协同、自动化、远程访问与工程效率；四个卫星仓提供主题皮肤、桌面宠物、社区 Agent 预设与社区插件索引，由创意工坊统一分发。

聚合包 `@linxin666/dsh-web-all` 可一次装齐主要能力，所有模块也支持独立安装。聚合包要求 DSH `>= 0.4.1-alpha.2`，各独立包的宿主范围以其 `package.json` 中的 `dsh.engines.dsh` 为准。

![DeepSeek Harness Web GUI 配合 dsh-web 插件全家桶的工作台主界面 — 任务看板、梁神模式、智能体小队、SSH 远程项目与主题皮肤](docs/screenshots/13-hero-main.png)

### 按使用场景快速选择扩展方案

| 使用场景 | 推荐能力 | 快速入口 |
| --- | --- | --- |
| Cron 定时巡检、子任务自动派发、GitHub Issue 到 PR 闭环 | 任务看板及其 GitHub、团队、手机与 SSH 扩展 | [任务看板](packages/dsh-task-board/README.zh.md) |
| 压缩上下文，用代码并发编排工具并联动官方 Agent Teams | 梁神模式与 PTC 程序化工具调用 | [梁神模式](packages/dsh-liangshen/README.zh.md) |
| 沉淀可复用角色，统一调度 DSH 成员与外部 CLI | 智能体小队、12 项管理/委派工具与四类 CLI 适配器 | [智能体小队](packages/dsh-agents/README.zh.md) |
| 在对话旁观看并控制浏览器，完成前端回归与网页排障 | 实时浏览器视图、CDP 投屏与 16 项浏览器工具 | [实时浏览器视图](packages/dsh-browser-view/README.zh.md) |
| 不在电脑旁时继续会话、审批权限并查看看板与用量 | 手机 App 远程桥接、APNs 推送与任务看板远端面 | [手机 App 远程访问](packages/dsh-remote-bridge/README.zh.md) |
| 在一个窗口管理多台 Linux 服务器的会话、文件与 Git | SSH 多设备项目、原生会话镜像、终端、SFTP 与隧道 | [SSH 远程运维](packages/dsh-ssh/README.zh.md) |
| 追踪 Token 用量、峰谷费用、余额与编程套餐配额 | 使用统计、侧栏速览卡与 Token 银行 | [用量统计](packages/dsh-usage/README.zh.md) |
| 检索、批量归档或自动清理不断堆积的会话 | 会话归档管理与可选生命周期策略 | [会话归档管理](packages/dsh-session-archive/README.zh.md) |
| 统一导入和管理 Skill，或在对话与文档预览中查看 Mermaid 图示 | 技能中心、图示渲染与 Windows 私有 Bash | [更多插件](#更多插件more-plugins) |
| 更换主题、调整配色或领养桌面宠物 | 皮肤中心、Live2D 与精灵图桌宠、壁纸引擎社区插件 | [皮肤与桌面宠物](#皮肤与桌面宠物skins-and-desktop-pets) |

## 官方桌面客户端

官方 DeepSeek Harness Desktop 与 `dsh web` 共用 `~/.dsh` 数据目录。桌面端的 `desktop` profile 由应用内管理，外部 `dsh plugin` 命令无法写入，因此请在客户端内安装：

1. 打开左侧边栏的「插件」页面。
2. 在安装输入框中填入 `@linxin666/dsh-web-all`（或 `@linxin666/dsh-web-all@latest`）并安装。
3. 完全退出并重新启动客户端，再到「设置 → Web 扩展」或插件页按需配置各功能。

聚合包默认关闭 SSH 与技能中心，可在左侧边栏「插件」页的 `dsh-web-all` 组件行列表中分别开启。Windows x64 会自动启用随包分发的私有 Bash 工具，其他平台自动禁用该行。

## 创意工坊（dsh-market.com）

[创意工坊](https://dsh-market.com) 是 DSH 生态的资产与扩展分发平台，当前收录 **68 款主题皮肤**、**12 只桌面宠物**、**299 项社区插件**与 **33 个社区 Agent 预设**，并输出含 **290 个带版本条目**的 Format 1 插件市场索引 `manifest/plugin-market-index.json`。目录随社区投稿持续更新。

![DeepSeek Harness 创意工坊 dsh-market.com — 主题皮肤、Live2D 桌面宠物、社区插件与 Agent 预设市场](docs/screenshots/31-market-home.png)

在 Web GUI 中，通过「设置 → Web 扩展 → 创意工坊」即可浏览线上目录：皮肤与宠物下载到 `$DSH_HOME` 对应目录后可直接选用，社区插件提供安装说明并交给插件管理处理，社区 Agent 预设下载后保持惰性，需明确确认启用后才向新会话开放。预设启用状态仅存续于当前宿主进程，每次读取都会校验 sha256 provenance；组合画像与人工确认用于降低误操作风险，不构成安全沙箱。

社区插件索引覆盖集成、知识管理、界面、实用工具、工具、安全与智能体扩展等分类，完整列表见 [community.json](https://github.com/zhu1090093659/dsh-community-plugins/blob/main/community.json)。工坊站点源码位于本仓库 `market/`：静态前端由 `scripts/market-build` 生成，匿名点赞由 Cloudflare Workers 与 D1 承载并受 Turnstile 保护。第三方索引与生态导航也可访问 [dshfind](https://dshfind.com)。

## 功能插件

以下按场景概览仓内功能。默认安装聚合包后，除 SSH（`web-ui-ssh`）与技能中心（`web-ui-skill-explorer`）两行默认关闭外，其余行均随包装载；`dsh-win-bash` 仅在 Windows x64 启用。任一行都可以在左侧边栏「插件」页对应组件列表中独立启停，单独安装某个插件时则按该包默认值启用。

### 任务看板（Task Board · Cron 定时调度与多 Agent 自动化流水线）

任务看板（`dsh-task-board`）是运行在 DSH 宿主中的权威任务账本与长程调度引擎，入口位于侧边栏「任务看板」，详见 [任务看板文档](packages/dsh-task-board/README.zh.md)。

- **宿主调度**：四列看板、归档视图与来源分组由 Host 进程驱动，浏览器只负责呈现。支持带 IANA 时区的 Cron 定时、单次计划、次数上限、跨平台防休眠电源保护与 Token 预算；关闭前端不影响执行，宿主离线期间错过的触发点按跳过处理。
- **自动化执行**：按卡片来源组织任务，支持标签执行提示、多模态附件、执行快照与冻结交接包。启用树状子任务后，父卡通过梁神模式与会话工具逐张读取并派发子任务，结束时回填或由宿主幂等兜底结算；权限与预算门控在人工确认前不会放行。
- **扩展与工具**：GitHub、团队协作、手机远端与 SSH 远端执行作为独立提供方接入同一账本，另有 8 项 `task_board_*` 模型工具与字段投影控制，避免大卡片挤占上下文。

| 多列看板与智能体协作 | 后台定时调度与参数配置 |
| --- | --- |
| ![DeepSeek Harness 任务看板界面 — AI 智能体五列任务状态流转、标签筛选与来源分组](docs/screenshots/09-task-board.png) | ![DeepSeek Harness 任务详情与后台定时执行设置 — 智能体执行参数、Cron 调度与执行历史](docs/screenshots/10-task-board-detail-cron.png) |

### 梁神模式（LiangShen Mode · PTC 程序化工具调用与低开销运行时）

梁神模式（`dsh-liangshen`）通过「设置 → Agent 预设」或新建会话输入框的拨杆启用，详细配置见 [梁神模式文档](packages/dsh-liangshen/README.zh.md)。它直接向宿主 `agentPresets` 注册预设，不向 `~/.dsh/.agent-presets` 写文件。

- **提示词与调度规则**：`minimal-prompt` 白名单只保留精简 Persona、计划与团队策略、PTC SDK 说明和按需 MCP 摘要；可关闭的 `dispatcher` 附加调度、分诊与验收规则。工作区指令默认继续由官方指令机制投递，也可切换为系统提示词或一次性提示。
- **工具编排与事实上下文**：默认以 PTC 将工具调用收拢到 `run_code`，高扇出工具族按命名空间分页并在 `tool_activate` 后进入可用集合；`fact_register` 将关键约束就近投射到最新消息附近，减少长会话遗忘。
- **官方 Agent Teams 联动**：为没有既有团队选择的梁神根会话开启官方 Team 模式并保留协作策略提示；用户后续手动修改或恢复会话里的团队选择会被尊重。

### 智能体小队（Agent Squads · Agent Teams、Claude Code / Codex CLI Harness 与 @ 唤醒）

智能体小队（`dsh-agents`）位于侧边栏「智能体」，提供「小队 / Harness」双页签，详见 [智能体小队文档](packages/dsh-agents/README.zh.md)。它复用官方 Agent Teams 运行期，插件自身负责可复用角色账本、整队编排、统一委派与外部 CLI 桥接。

- **可复用角色与整队运行**：小队和成员保存在宿主账本中，成员可绑定 DSH 预设、权限、模型与专属简报，也可改绑外部 Harness。整队运行时先落盘再开启官方 Team；`agents_delegate` 可按成员、`<小队> / <成员>` 或 `harness:<id>` 发起委派，并提供 12 项管理、调度与委派工具。
- **输入框唤醒与实时面板**：在输入框键入 `@` 选择成员或 Harness 即可创建会话或打开悬浮实时面板，支持工具调用进度、追问、取消与权限审批。小队页的「对话生成配置」会先读取目录并提出最小权限方案，用户确认后才写入账本。
- **四类 CLI 适配器**：Claude Code、Codex、Kimi Code 与 Antigravity 分别由独立 host-only 子插件接入；持久流式会话、每轮发言、模型钉住、`manual` 审批以及经 `dsh-ssh` 的远端执行均由统一 Harness 服务托管。

### 实时浏览器视图（Browser View · CDP 实时投屏与网页自动化）

实时浏览器视图（`dsh-client-ui-browser-view`）位于会话右侧栏或引导胶囊，详见 [浏览器视图文档](packages/dsh-browser-view/README.zh.md)。

- **可观看的受控浏览器**：右侧栏通过 CDP 推流显示当前页面、URL、标题与操作摘要；点击、输入、滚动等动作带指针轨迹与边框反馈，减少动态效果偏好下改为即时呈现。
- **隔离上下文与真实浏览器接管**：默认每个会话使用独立的一次性 Chromium 上下文，互不共享 Cookie 与存储；启用 `realBrowserEnabled` 后可通过回环 CDP 接管用户以独立数据目录启动的 Chrome 或 Edge，直接复用既有登录态而不读取或复制 Cookie 数据库。
- **自动化工具与证据**：提供导航、点击、输入、快照差异、查找、等待、求值、控制台、网络详情与无损区域截图等 16 项 `browser_*` 工具；截图直接作为附件进入对话，越界或超出附件预算时显式报错。

### 手机 App 远程访问（Mobile Remote · iOS / Android 原生客户端与协议 v1）

安装 `dsh-remote-bridge` 后，手机原生 App 通过精确路径 `/ios/v1` 的 WebSocket 协议 v1 连接宿主。电脑端可从「设置 → 远程连接」的配对卡或侧边栏底部配对按钮取码，详见 [远程桥接文档](packages/dsh-remote-bridge/README.zh.md)。

- **会话与交互**：订阅式推送会话增量并支持 `sinceSeq` 续传、历史分页、幂等发言、中断、分叉、斜杠指令与 Skill；能力按握手协商，当前主版本为 1。
- **审批与通知**：权限请求通过 `approval.request` 直达手机，悬置审批在重连后补发；可选 APNs 推送与 iOS 实时活动在回合结束或出现待答提问时提醒用户。
- **同步看板与整页卡**：任务看板经 `board.v1` 扩展缝与手机读写同一宿主账本，`ui_present` 可下发自包含交互页面并把用户的首个动作作为工具返回值。
- **配对与网络边界**：取码仅限本机回环，二维码内是一次性 30 秒 bootstrap token，扫码后经 P-256 挑战应答换取可吊销设备令牌。公网中继默认开启，Cloudflare 隧道与局域网转发可按需选择，所有公网入口只放行 `/ios/v1`。

[Android 版可从 Whale GitHub Releases 下载 APK](https://github.com/zhu1090093659/whale/releases)；[iOS App 还在内测，欢迎来 Discord 交流](https://discord.gg/JdKTTdpUH)。

### 远程连接与 SSH 运维（SSH Ops · 多设备项目、原生会话镜像与集群运维）

SSH 远程运维（`dsh-ssh`）在侧边栏「SSH」入口管理主机、连接与远程项目，详见 [SSH 文档](packages/dsh-ssh/README.zh.md)。聚合包内该行默认关闭，独立安装时默认启用。

- **主机与凭据**：支持私钥、受管密钥、密码、系统 `ssh-agent`、多级 `ProxyJump` 与 `ProxyCommand`，可导入 `~/.ssh/config`。密码、口令与导入的私钥正文经 AES-256-GCM 加密保存，主密钥存放在操作系统钥匙串；不涉密的清单读取不会触发解锁。
- **多设备侧栏与原生镜像**：远程项目与会话可并入左侧栏工作区，并在新建会话页选择目标设备。远端 DSH 的父会话与子智能体日志可镜像为本机原生会话，由远端宿主执行并支持排队发送与插话；镜像不可用或携带图片时回退到自绘视图。
- **远程侧边栏与数据链路**：提供受工作目录约束的远程文件预览与编辑、只读 Git 状态与差异、远端侧边对话与待办查看；常驻 worker、冷启动索引快照、增量分页与熔断机制降低往返开销。
- **终端、传输与运维工具**：包含多标签 xterm.js Web 终端、SFTP 上传下载、本机回环端口转发、集群并发命令，以及 `ssh_list`、`ssh_exec`、`ssh_upload`、`ssh_download`、`ssh_tunnel`、`ssh_cluster` 六项模型工具。

### 使用统计（Usage Statistics · Token 追踪、峰谷计费与余额监控）

使用统计（`dsh-usage`）位于「设置 → Web 扩展 → 使用统计」，并在侧栏「设置」上方提供可折叠速览卡，详见 [用量统计文档](packages/dsh-usage/README.zh.md)。

- **台账与趋势**：从会话事件折叠输入、输出、缓存读写 Token，按本地日期持久化并支持历史日期回溯、近 30 天模型趋势、供应商余额与套餐配额。
- **峰谷与费用估算**：DeepSeek 官方路由按北京时间工作日峰谷、周末与法定节假日估算费用，并在速览卡标注当前时段；历史桶保留当时的计价口径。
- **Token 银行**：窗口内用量按每 100 万 tokens 兑 1 鲸元生成可保存与系统分享的「鲸元券」；消费行优先反映可观测的官方余额累计变化。

供应商余额与套餐探测在宿主侧周期执行，API key 不进入浏览器。统计自插件首次启用起累计，不回填历史数据。

![DeepSeek Token 用量统计与 Token 银行 — API 峰谷消耗追踪、编程套餐配额与鲸元券](docs/screenshots/35-usage-token-bank.webp)

### 会话归档管理（Session Archive Manager · 检索、批量归档与生命周期策略）

会话归档管理（`dsh-session-archive`）在「设置 → 已归档会话」分区提供集中治理，详见 [会话归档文档](packages/dsh-session-archive/README.zh.md)。

- **盘点与检索**：覆盖活跃、已归档、空白、子代理、无工作区与元数据缺失的历史会话，可查看完整 ID、工作区、最后活动、归档时间、大小与子会话数，并按状态、工作区、标题或 ID 检索和排序。
- **批处理与物理删除**：支持跨筛选保留选择、批量归档、恢复与仅重试失败项；物理删除按会话族级联并保护当前会话、运行中会话及有运行中后代的会话，只删除插件索引确认位于 `$DSH_HOME/sessions` 内的存储，不回收共享内容寻址附件。
- **可选自动策略**：自动归档与自动清理默认关闭且彼此独立，可先预览再执行；归档时间只取插件台账，安装前已归档的会话默认不进入自动清理。

### 更多插件（More Plugins）

| 插件 | npm 包 | 作用 |
| --- | --- | --- |
| [图示渲染](packages/dsh-diagrams/README.zh.md) | `@linxin666/dsh-client-ui-diagrams` | 在聊天与文档预览中把 `mermaid` 代码块原地渲染为 SVG，并按需加载运行时、跟随主题重绘。 |
| [Windows 常驻私有 Bash](packages/dsh-win-bash/README.zh.md) | `@linxin666/dsh-win-bash` | 为 Windows x64 会话提供随包校验的 MinGit 载荷与持久 `win_bash` 进程，跨调用保留目录与环境。 |
| [技能中心](packages/dsh-skill-explorer/README.zh.md) | `@linxin666/dsh-client-ui-skill-explorer` | 按来源浏览与管理 Skill，支持编辑、模板、目录和 `.zip` 批量导入及 `.trash` 回收站。 |
| [插件增强](packages/dsh-plugin-manager/README.zh.md) | `@linxin666/dsh-client-ui-plugin-manager` | 官方插件页的批量更新、运行时最低版本门控、预检回滚、内置插件开关与只读 Agent 预设页签。 |
| [GitHub 同步](packages/dsh-task-board-github/README.zh.md) | `@linxin666/dsh-client-ui-task-board-github` | 将 GitHub Issue 与 PR 状态双向同步到任务看板，驱动修复与合并闭环。 |
| [团队协作](packages/dsh-task-board-team/README.zh.md) | `@linxin666/dsh-client-ui-task-board-team` | 把云端 team-hub Issue 投影为看板任务，并由本地小队成员认领、执行与返工。 |
| [手机远端面](packages/dsh-task-board-remote/README.zh.md) | `@linxin666/dsh-task-board-remote` | 让已配对手机经远程桥读写同一份任务账本、模型目录与 revision 事件。 |
| [SSH 远端执行](packages/dsh-task-board-ssh/README.zh.md) | `@linxin666/dsh-client-ui-task-board-ssh` | 经 SSH 在远端以无头 `direct` 或本地 `proxy` 模式执行卡片，支持 `git` 工作树隔离。 |
| [创意工坊客户端](packages/dsh-market/README.zh.md) | `@linxin666/dsh-client-ui-market` | 在 Web GUI 设置中浏览并安装皮肤、宠物、社区插件与 Agent 预设。 |
| [Web 扩展设置](packages/dsh-web-settings/README.zh.md) | `@linxin666/dsh-client-ui-web-ui-settings` | 注册一级「Web 扩展」分区，聚合家族插件的设置卡片与二级页签。 |
| [会话 ID 辅助](packages/dsh-session-id/README.zh.md) | `@linxin666/dsh-client-ui-session-id` | 在会话环境行复制当前 ID，并从侧栏底部检索全部会话 ID；独立可选包。 |
| [俄语语言包](packages/dsh-i18n/README.zh.md) | `@linxin666/dsh-i18n` | 为家族插件命名空间注册俄语字典，缺失键沿官方 SDK 链回退英文。 |

### 皮肤与桌面宠物（Skins and Desktop Pets）

皮肤中心（`@linxin666/dsh-client-ui-skin-center`）是主题皮肤的统一加载器与渲染器，内置 Blue Fantasy（蓝色幻想），另有 67 款主题作为纯资产经创意工坊安装到 `$DSH_HOME/skins/<id>/`。皮肤目录以 `skin.json` 描述主题，可分别调整浅色与深色的强调色、背景色、前景色和对比度。

- **安全切换**：试穿与应用共用原子切换流程，最新请求生效、失败保留旧皮肤；试穿不落盘，只有「应用」才持久化。首屏由宿主注入当前皮肤属性与样式，刷新不闪回默认外观。
- **背景效果**：背景遮蔽度、空会话与有内容会话的独立模糊、输入卡局部磨砂和消息气泡不透明度均可调节。皮肤 CSS 在独立 worker 中经过安全转换，选择器限定在 `html[data-dsh-skin]` 下并拒绝 `@import` 与远程资源。
- **桌面宠物与壁纸**：`@linxin666/dsh-pet` 支持 Live2D 与精灵图桌宠，按空闲、思考、调用工具、完成与失败等会话状态切换动画，并提供多会话状态气泡、互动养成与可选语音包；仓库收录 12 只宠物，其中部分仅经工坊分发。动态壁纸由社区插件「壁纸引擎」提供，渲染时与皮肤中心交接舞台，停止后恢复原皮肤。

![DeepSeek Harness 主题皮肤 — Blue Fantasy 蓝色幻想毛玻璃暗黑沉浸风格预览](docs/screenshots/17-skin-blue-fantasy-dark.png)

皮肤契约、CSS 安全规则与壁纸联动细节见 [dsh-skins 仓库](https://github.com/zhu1090093659/dsh-skins)；宠物清单格式、互动规则与第三方声明见 [dsh-pet 仓库](https://github.com/zhu1090093659/dsh-pet)。

## 快速上手

### 系统要求

- 已安装 DeepSeek Harness，且 `dsh web` 可正常启动。聚合包要求 DSH `>= 0.4.1-alpha.2`；各独立插件的最低宿主版本以其 `package.json` 为准。
- 从 npm 安装无需本地构建工具；从源码构建需要 Node.js 24.x（`>= 24.22.3`）或 `>= 26.13.1` 与 pnpm 11。外部 CLI Harness 需另行安装对应 CLI。

### 三步上手（npm 安装，推荐）

- **DSH Web CLI**：先在 profile 的 `pnpm-workspace.yaml` 配置构建脚本审批（见「安装排障」），再执行 `dsh plugin --profile web add @linxin666/dsh-web-all@latest`；彻底重启 `dsh web`；最后到「设置 → Web 扩展」调整插件，并按需在插件页开启 SSH 与技能中心。
- **官方桌面客户端**：在客户端左侧「插件」页输入 `@linxin666/dsh-web-all@latest` 安装；完全退出并重启客户端；再到「设置 → Web 扩展」配置功能。

> 仅需主题时可单独安装 `@linxin666/dsh-client-ui-skin-center`。若因包管理器发布冷却门禁装到旧版本，请参阅「安装排障」。

### 从 GitHub 仓库直接安装

仓库根目录声明了标准 `dsh.bundle` 装配清单，可直接从仓库安装，无需手动克隆与构建：

```sh
dsh plugin --profile web add github:zhu1090093659/dsh-web
# 或使用完整 git 地址：dsh plugin --profile web add git+https://github.com/zhu1090093659/dsh-web.git
```

该方式与从 npm 安装聚合包等价，二者择一；不要同时安装两种来源，以免产生重复行。

### 从仓库安装（开发调试）

二次开发或调试时，从源码构建并挂载到本地 profile：

```sh
# 1. 克隆源码仓库
git clone https://github.com/zhu1090093659/dsh-web.git
cd dsh-web

# 2. 安装依赖并对齐宿主 SDK，然后构建全包
pnpm run deps:install
pnpm build

# 3. 将本地包软链挂载到 web profile，并注册聚合包
node scripts/link-profile.mjs
dsh plugin --profile web add link:$(pwd)/packages/dsh-web-all

# 4. 重启服务
dsh web
```

> profile 不是 pnpm workspace，聚合包里的 `workspace:*` 依赖会回退到 npm 解析。若线上版本与本地构建不一致，先运行 `node scripts/link-profile.mjs` 再启动宿主。

### 单独安装某个插件

不需要全家桶时，用 `dsh plugin --profile web add <包名>@latest` 安装下表中的任意公开包。聚合包之外共有 28 个非聚合公开包；独立安装 SSH 与技能中心时默认启用，`dsh-client-ui-session-id` 不属于聚合包，需要时请单独安装。

<details>
<summary><strong>全部 npm 包一览</strong></summary>

所有家族插件均以 `@linxin666/dsh-*` 命名空间公开发布于 npm：本仓 `packages/` 下 25 个包（24 个功能/插件包 + 聚合包 `dsh-web-all`，其中 23 个兄弟包被聚合包依赖）加 4 个独立卫星仓包，共 29 个包：

| npm 包名 | 文档入口 | 功能说明 |
| --- | --- | --- |
| [@linxin666/dsh-web-all](https://www.npmjs.com/package/@linxin666/dsh-web-all) | [README](packages/dsh-web-all/README.zh.md) | 全家桶聚合包：聚合 23 个仓内兄弟插件与 4 个卫星仓包（含皮肤、宠物、预设与社区索引），SSH 与技能中心按需按行开启，内置 compat 兼容层 |
| [@linxin666/dsh-client-ui-task-board](https://www.npmjs.com/package/@linxin666/dsh-client-ui-task-board) | [README](packages/dsh-task-board/README.zh.md) | 任务看板：Host 权威 Schema v7 四列账本、1–3 层子任务父卡自治派发、标签执行提示、多模态附件与 Cron/单次定时及防休眠保护 |
| [@linxin666/dsh-liangshen](https://www.npmjs.com/package/@linxin666/dsh-liangshen) | [README](packages/dsh-liangshen/README.zh.md) | 梁神模式：精简 Persona 与白名单提示过滤、可开关调度规则、PTC run_code 传输、按需工具分页、事实登记簿与自动开启官方 Agent Teams |
| [@linxin666/dsh-agents](https://www.npmjs.com/package/@linxin666/dsh-agents) | [README](packages/dsh-agents/README.zh.md) | 智能体小队：可复用成员与 Lead（支持 DSH 预设或 Harness）、12 项小队/委派工具、@ 唤醒悬浮实时面板、对话生成配置与四大 CLI 持久流式委派 |
| [@linxin666/dsh-agents-claude-code](https://www.npmjs.com/package/@linxin666/dsh-agents-claude-code) | [README](packages/dsh-agents-claude-code/README.zh.md) | CLI Harness 适配器：为 dsh-agents 注册 Claude Code（原生 stream-json）适配器 |
| [@linxin666/dsh-agents-codex](https://www.npmjs.com/package/@linxin666/dsh-agents-codex) | [README](packages/dsh-agents-codex/README.zh.md) | CLI Harness 适配器：为 dsh-agents 注册 Codex（原生 app-server）适配器 |
| [@linxin666/dsh-agents-kimi-code](https://www.npmjs.com/package/@linxin666/dsh-agents-kimi-code) | [README](packages/dsh-agents-kimi-code/README.zh.md) | CLI Harness 适配器：为 dsh-agents 注册 Kimi Code（ACP）适配器 |
| [@linxin666/dsh-agents-antigravity](https://www.npmjs.com/package/@linxin666/dsh-agents-antigravity) | [README](packages/dsh-agents-antigravity/README.zh.md) | CLI Harness 适配器：为 dsh-agents 注册 Antigravity（ACP）适配器 |
| [@linxin666/dsh-client-ui-browser-view](https://www.npmjs.com/package/@linxin666/dsh-client-ui-browser-view) | [README](packages/dsh-browser-view/README.zh.md) | 实时浏览器视图：右侧栏 CDP 实时投屏、每会话隔离浏览器上下文或真实已登录浏览器接管与 16 项交互/无损截图工具 |
| [@linxin666/dsh-remote-bridge](https://www.npmjs.com/package/@linxin666/dsh-remote-bridge) | [README](packages/dsh-remote-bridge/README.zh.md) | 手机 App 远程访问：协议 v1 WebSocket（/ios/v1）、审批推送与 APNs、小队与看板同步、ui_present 交互卡与公网中继/隧道/局域网接入 |
| [@linxin666/dsh-ssh](https://www.npmjs.com/package/@linxin666/dsh-ssh) | [README](packages/dsh-ssh/README.zh.md) | SSH 远程运维：多设备项目并入侧栏、原生会话镜像、排队插话、Web 终端、SFTP、隧道、集群执行与 6 项 ssh_* 工具（AES-256-GCM 凭据加密） |
| [@linxin666/dsh-usage](https://www.npmjs.com/package/@linxin666/dsh-usage) | [README](packages/dsh-usage/README.zh.md) | 用量统计：Token 分桶台账与日期回溯、DeepSeek 峰谷节假日计费、侧栏速览卡、套餐追踪与 Token 银行 |
| [@linxin666/dsh-client-ui-task-board-github](https://www.npmjs.com/package/@linxin666/dsh-client-ui-task-board-github) | [README](packages/dsh-task-board-github/README.zh.md) | 任务看板扩展：GitHub Issues 与 PR 状态双向同步及自动化提 PR 闭环 |
| [@linxin666/dsh-client-ui-task-board-team](https://www.npmjs.com/package/@linxin666/dsh-client-ui-task-board-team) | [README](packages/dsh-task-board-team/README.zh.md) | 任务看板扩展：绑定本地 dsh-agents 成员认领云端 team-hub Issue、问题路由与返工 |
| [@linxin666/dsh-task-board-remote](https://www.npmjs.com/package/@linxin666/dsh-task-board-remote) | [README](packages/dsh-task-board-remote/README.zh.md) | 任务看板扩展：将看板能力面 board.v1 挂载至 dsh-remote-bridge 供已配对手机读写 |
| [@linxin666/dsh-client-ui-task-board-ssh](https://www.npmjs.com/package/@linxin666/dsh-client-ui-task-board-ssh) | [README](packages/dsh-task-board-ssh/README.zh.md) | 任务看板扩展：经 dsh-ssh 在远端以无头 direct 或本地 proxy 模式运行卡片（git 工作树支持） |
| [@linxin666/dsh-session-archive](https://www.npmjs.com/package/@linxin666/dsh-session-archive) | [README](packages/dsh-session-archive/README.zh.md) | 会话归档管理：全量多维检索、跨筛选批量归档恢复、级联物理删除与自动生命周期策略 |
| [@linxin666/dsh-client-ui-skill-explorer](https://www.npmjs.com/package/@linxin666/dsh-client-ui-skill-explorer) | [README](packages/dsh-skill-explorer/README.zh.md) | 技能中心：按来源分级浏览、.zip/目录批量导入、文件技能启停与 .trash 回收站 |
| [@linxin666/dsh-client-ui-diagrams](https://www.npmjs.com/package/@linxin666/dsh-client-ui-diagrams) | [README](packages/dsh-diagrams/README.zh.md) | 图示渲染：把会话与文档预览中的 mermaid 代码块按需原地渲染为 SVG |
| [@linxin666/dsh-win-bash](https://www.npmjs.com/package/@linxin666/dsh-win-bash) | [README](packages/dsh-win-bash/README.zh.md) | Windows 常驻私有 Bash：面向 Windows x64 会话的 SHA256 校验随包 MinGit 常驻 win_bash 进程 |
| [@linxin666/dsh-i18n](https://www.npmjs.com/package/@linxin666/dsh-i18n) | [README](packages/dsh-i18n/README.zh.md) | 俄语语言包：复用宿主 ru 语言定义，为 18 个家族插件命名空间注册 ru 字典 |
| [@linxin666/dsh-client-ui-session-id](https://www.npmjs.com/package/@linxin666/dsh-client-ui-session-id) | [README](packages/dsh-session-id/README.zh.md) | 会话 ID 辅助：会话环境行与侧边栏底部全量会话 ID 搜索复制（独立可选包） |
| [@linxin666/dsh-client-ui-market](https://www.npmjs.com/package/@linxin666/dsh-client-ui-market) | [README](packages/dsh-market/README.zh.md) | 创意工坊客户端：在 GUI 内浏览与一键安装皮肤、桌面宠物、插件与社区预设 |
| [@linxin666/dsh-client-ui-plugin-manager](https://www.npmjs.com/package/@linxin666/dsh-client-ui-plugin-manager) | [README](packages/dsh-plugin-manager/README.zh.md) | 插件增强：官方插件页批量更新工具条、运行时版本门控、预检回滚与内置插件/预设页签 |
| [@linxin666/dsh-client-ui-web-ui-settings](https://www.npmjs.com/package/@linxin666/dsh-client-ui-web-ui-settings) | [README](packages/dsh-web-settings/README.zh.md) | 综合设置面板：注册一级「Web 扩展」分区并承载家族插件配置卡片 |
| [@linxin666/dsh-client-ui-skin-center](https://www.npmjs.com/package/@linxin666/dsh-client-ui-skin-center) | [dsh-skins](https://github.com/zhu1090093659/dsh-skins) | 皮肤中心（卫星仓）：主题皮肤唯一加载与渲染引擎，内置 Blue Fantasy、自定义配色与即时试穿 |
| [@linxin666/dsh-pet](https://www.npmjs.com/package/@linxin666/dsh-pet) | [dsh-pet](https://github.com/zhu1090093659/dsh-pet) | 桌面宠物（卫星仓）：Live2D 与精灵图互动伴侣，跟随智能体生命周期、多会话气泡与语音包扩展 |
| [@linxin666/dsh-client-ui-preset-center](https://www.npmjs.com/package/@linxin666/dsh-client-ui-preset-center) | [dsh-presets](https://github.com/zhu1090093659/dsh-presets) | 预设中心（卫星仓）：社区 Agent 预设本地惰性库、组合画像展示与按需声明启用 |
| [@linxin666/dsh-client-ui-community-plugins](https://www.npmjs.com/package/@linxin666/dsh-client-ui-community-plugins) | [dsh-community-plugins](https://github.com/zhu1090093659/dsh-community-plugins) | 社区插件索引（卫星仓）：驱动创意工坊与设置页社区插件目录的权威数据源 |

</details>

### 验证与卸载

安装后彻底重启 `dsh web` 或完全退出并重开桌面客户端。侧边栏出现对应入口，或「设置」中出现「Web 扩展」，即表示加载成功；也可运行 `dsh --profile web --dump-config` 检查挂载层。SSH 或技能中心缺失时，先确认聚合包对应行已启用。

卸载聚合层执行 `dsh plugin --profile web remove @linxin666/dsh-web-all` 并重启；单独安装过的子包如有残留，用同样命令移除对应包名。挂载原理见 [插件入桶指南](docs/plugins.md) 与 [架构总览](docs/architecture.md)。

### 安装排障

<details>
<summary><strong>展开查看常见安装与构建排障方案</strong></summary>

<br>

> **pnpm 严格依赖隔离导致模块找不到**：pnpm 默认的 `isolated` 模式仅将聚合包链接在顶层，部分子包可能被放置在嵌套目录，导致 `dsh web` 启动时报错 `Cannot find package '@linxin666/dsh-...'`。若遇到此情况，可在 profile 目录的 `pnpm-workspace.yaml` 中添加配置 `nodeLinker: hoisted`（或 `public-hoist-pattern: ['@linxin666/*']`）后重新安装。

> **构建脚本被拦截 (ERR_PNPM_IGNORED_BUILDS)**：这三项审批必须在首次 add 之前就位。正确顺序是重置 profile（官方 `--from-default-profile web`）或换新 profile，在 `<profile>/pnpm-workspace.yaml` 里把三项写成映射，再执行 add：
>
> ```yaml
> allowBuilds:
>   cloudflared: true
>   cpu-features: true
>   ssh2: true
> ```
>
> 必须写成上面的映射形式：列表形式会被 pnpm 改写成 `'0': cloudflared` 之类的占位条目，重跑时还会回退已解析的包（`Packages: -10`）。装失败后补审批重跑会 exit 0，但 `dsh.profile.bundles` 仍无该行：静默半挂载，重跑修不回来，需要先 remove 再 add。已带审批的存量 profile 升级不受影响。

> **pnpm 11 发布时间门禁问题**：在包版本发布后的短时间内，pnpm 11 的默认安全策略（`minimumReleaseAge`）可能会尝试回退拉取旧版本。建议在 profile 目录的 `pnpm-workspace.yaml` 中排除相关命名空间以确保获取最新版本：
>
> ```yaml
> minimumReleaseAgeExclude:
>   - '@linxin666/*'
> ```

</details>

## 兼容性与运行环境

dsh-web 针对主流操作系统、现代化浏览器及多种网络拓扑进行了工程适配与兼容性验证：

| 维度 | 支持范围与技术规格 |
| --- | --- |
| 宿主运行环境 | DeepSeek Harness CLI（`dsh web`）、官方桌面客户端（DeepSeek Harness Desktop） |
| DSH 版本 | 聚合包 `dsh-web-all` 最低要求 DSH >= 0.4.1-alpha.2；独立插件遵循各自声明的 `dsh.engines.dsh` 范围（插件管理器按此门控更新） |
| 操作系统 | macOS（Apple Silicon M 系列与 Intel）、Windows 10/11（含 WSL2；`dsh-win-bash` 面向 Windows x64）、Linux（Ubuntu、Debian、Fedora、Arch、CentOS 等） |
| 浏览器与移动设备 | 桌面浏览器（Chrome、Edge、Safari、Firefox，实时浏览器视图基于 Chromium CDP）；原生手机 App（iOS App 内测中，协议 v1 接入）；移动浏览器访问由官方 Remote Connection 提供 |
| SSH 远端环境要求 | 多设备远程项目聚合要求远端具备 POSIX `/bin/sh`、可用 `node`（位于 PATH 或 nvm/fnm/volta/Homebrew 常见路径）以及 JSONL 会话日志（`session.v*.jsonl` / `.jsonl.zstd`）；多设备项目聚合暂不支持仅 SQLite（`sessions.sqlite`）存储的远端或 Windows OpenSSH 远端 |
| 网络连接架构 | 本机环回（127.0.0.1）、局域网互联（LAN）、远程桥公网中继（默认开启）、Cloudflare Tunnel / Tailscale / FRP / Nginx 反向代理（非回环反向代理访问需宿主 `--trusted-host` 与官方 connection 准入） |
| 模型与外部 CLI 生态 | DeepSeek 官方（V4.1 系列、`deepseek-flash` 等）与 Anthropic Claude、OpenAI / Codex、Google Gemini、Kimi (Moonshot)、GLM 智谱、MiniMax、Ollama、SiliconFlow、OpenRouter、ZenMux 等；外部 CLI Harness 支持 Claude Code、Codex、Kimi Code、Antigravity |
| 运行时依赖 | npm 安装无需全局构建环境；源码编译需 Node.js 24.x（>= 24.22.3）或 >= 26.13.1、pnpm 11 与 Cordis ~4.3.1-alpha.3 |

## 常见问题

<details>
<summary><strong>安装并重启后，为什么没有看到插件入口？</strong></summary>

先确认安装到了目标 profile（`dsh web` 使用 `--profile web`），并用 `dsh --profile web --dump-config` 检查挂载层。仅刷新网页不会加载新的后端模块，必须彻底重启进程。桌面端的 `desktop` profile 由客户端专管，外部 `dsh plugin` 会拒绝写入，请在客户端内安装。若聚合包已加载但缺少 SSH 或技能中心，请到「插件」页开启 `web-ui-ssh` 与 `web-ui-skill-explorer` 行。

</details>

<details>
<summary><strong>关闭浏览器或电脑休眠后，定时任务还会执行吗？</strong></summary>

调度与执行由宿主进程负责，关闭前端标签页不影响任务。宿主退出、关机或深度睡眠期间错过的触发点会跳过而不补跑。开启看板的「电源保护」可阻止整机空闲休眠，但无法阻止手动合盖、主动休眠或断电。

</details>

<details>
<summary><strong>手机 App 远程访问必须在同一 Wi-Fi 下吗？</strong></summary>

不需要。手机原生 App 经 `dsh-remote-bridge` 的 `/ios/v1` 接入，公网中继默认开启；也可在插件设置中启用 Cloudflare 隧道或局域网直连。配对后在 App 内可继续会话、审批工具权限、运行小队、同步看板与查看用量；APNs 推送与实时活动为可选能力。若想在手机浏览器打开完整 Web GUI，请使用官方 Remote Connection。

</details>

<details>
<summary><strong>实时浏览器视图会读取或复制我的浏览器 Cookie 吗？</strong></summary>

不会。默认隔离模式使用一次性 profile 的独立 Chromium 上下文，每会话彼此隔离。启用 `realBrowserEnabled` 后，经本机回环 CDP 接管用户自己启动的 Chrome 或 Edge，直接在该进程内点击、输入与截图，不导出或复制 Cookie 数据库。

</details>

<details>
<summary><strong>外部 CLI Harness 的权限审批是自动还是手动？</strong></summary>

每份 Harness 配置可选 `auto`（默认）或 `manual`。`auto` 面向无人值守，自动应答可判定的权限请求，遇到歧义选项会停下等待人工；`manual` 将请求以 `waiting-permission` 挂起并推送到实时界面，由用户逐个批准或拒绝。敏感环境建议使用 `manual`；各适配器支持范围见包内文档。

</details>

<details>
<summary><strong>试穿主题后如何还原？可以只安装单个插件或皮肤吗？</strong></summary>

「试穿」立即预览但不写盘，退出试穿或关闭面板即恢复已应用主题；只有点击「应用」才会持久化并在刷新后继续加载。可以只安装 `@linxin666/dsh-client-ui-skin-center` 或任意单个功能包；聚合行使用 `web-ui-` 前缀并直挂真实包，双挂载保护下独立安装优先。

</details>

## 已知限制

- **任务看板与离线调度**：调度依赖宿主进程存活；整机休眠或关机期间不补跑。带未完成子任务的父卡自治派发依赖梁神模式预设与兼容的子代理运行时。详见 [任务看板文档](packages/dsh-task-board/README.zh.md)。
- **SSH 凭据与远端环境**：凭据加解密依赖操作系统钥匙串，不可用时相关读写会明确失败。`ssh_exec` 与 `ssh_cluster` 返回的远端原始输出不脱敏，断线重连可能重发非幂等命令，`proxyCommand` 以宿主进程权限执行。多设备聚合要求远端具备 POSIX `/bin/sh`、`node` 与 JSONL 会话日志，暂不支持仅 SQLite 存储或 Windows OpenSSH 远端。
- **外部 CLI Harness**：需用户自行安装并保证 CLI 版本兼容。每个持久会话对应一个进程，最多同时存活 16 个，空闲或待审批 30 分钟后关闭；进程退出后不提供协议级会话恢复。经 `agents_delegate` 委派的 DSH 成员继承父会话权限，Harness 委派目标是外部一次性运行。
- **手机远程与浏览器视图**：手机流式交互经中继或隧道转发，往返时延随网络增加；已配对设备名册在宿主启动时读取，吊销后需重启生效，iOS App 仍在测试。浏览器工具与截图受附件预算限制，真实浏览器接管需用户自行以独立调试端口或兼容层启动 Chrome/Edge。
- **会话归档**：物理删除不可恢复且不回收共享内容寻址附件，由官方 SQLite 托管的会话会被拒绝物理删除；安装前已归档但未记录归档时间的会话默认不参与自动清理。详见 [会话归档文档](packages/dsh-session-archive/README.zh.md)。
- **构建与生效时机**：从源码构建需要 Node.js 24.x（`>= 24.22.3`）或 `>= 26.13.1` 与 pnpm 11；npm 安装不受此限制。插件版本更新后需重启宿主生效，多数设置开关支持热更新，以各包说明为准。

## 社区

欢迎加入社区，与其他用户交流使用技巧、分享小队配置与预设，或反馈缺陷与功能建议。扫描二维码加入「DSH Web 用户与开发者交流群」：

<img src="docs/community-center.jpg" alt="DeepSeek Harness (DSH) Web 插件生态用户与开发者交流群二维码" width="240">

也可以加入 [Discord 社区](https://discord.gg/JdKTTdpUH) 讨论（含 iOS App 内测动态），或前往 [GitHub Issues](https://github.com/zhu1090093659/dsh-web/issues) 提交问题、到 [GitHub Releases](https://github.com/zhu1090093659/dsh-web/releases) 查看版本与升级说明。

### 友情链接

- [LINUX DO](https://linux.do) — 有理想的技术社区。
- [dshfind](https://dshfind.com) — 面向 DeepSeek Harness 的学习与分享社区，聚合论文精读、插件超市与用户排名。

## 商务合作

欢迎技术交流、生态集成、定制开发与商业合作。如有意向，请发送邮件至 [chunlinzhu666@gmail.com](mailto:chunlinzhu666@gmail.com)。

## 文档

| 文档 | 说明 |
| --- | --- |
| [架构总览](docs/architecture.md) | 仓库分层、宿主与浏览器双半区、构建注入、聚合挂载与设置槽位。 |
| [开发流程](docs/development.md) | 本地环境、日常命令、测试分层、覆盖率与质量门禁。 |
| [插件入桶](docs/plugins.md) | 新插件脚手架、host/client 边界、聚合注册与本地链接验证。 |
| [工程不变量](docs/engineering-invariants.md) | 性能、安全、并发、资源上限与属性测试约定。 |
| [市场与卫星仓](docs/market-and-satellites.md) | 创意工坊构建、市场 API、四个卫星仓与发布校验。 |
| [文档规范](docs/AGENTS.md) | 文档分层、双语配对、README 结构、图片与赞助区维护规则。 |
| [国际化](docs/i18n.md) | 双语 README 三件套、文案键集与俄语字典约定。 |
| [Git 与运行约束](docs/git-and-runtime-ops.md) | SDK pin、运行中服务保护、分支与提交约定。 |
| [贡献指南](CONTRIBUTING.md) | 报告问题、提交改动、验证要求与评审流程。 |
| [决策记录](.agents/notes/README.md) | 架构与缺陷修复的设计取舍、验证和重审条件。 |

## 参与贡献

欢迎提交插件改进、缺陷修复、文档完善，以及新的皮肤、宠物、社区预设与社区插件索引条目。开始前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [AGENTS.md](AGENTS.md)。

- 仓库以 `dev` 为集成分支；所有插件只通过官方 Cordis bundle 与 profile 机制挂载，不修改 DSH 官方源码。提交信息遵循 Conventional Commits，代码、注释、文档、界面文案与提交信息均不使用 emoji。
- 修改插件文档时同步维护英文 `README.md`、中文 `README.zh.md` 与 `README.i18n.yaml`，遵循 [docs/AGENTS.md](docs/AGENTS.md) 的分层和媒体位置规则；改写完成后用 `pnpm docs:write-pair <包目录>` 重录配对哈希。
- 新插件使用 `node scripts/dsh-plugin-new <name>` 脚手架；皮肤和宠物改动提交到对应卫星仓，社区索引投稿遵循 [dsh-community-plugins](https://github.com/zhu1090093659/dsh-community-plugins) 的规范。
- 提交前运行完整门禁：`pnpm typecheck && pnpm lint && pnpm test && pnpm test:standards && pnpm docs:check && pnpm i18n:check && pnpm emoji:check`。涉及聚合或市场时补跑 `pnpm aggregate:check` 或 `pnpm market:check`；具体流程见 [开发流程](docs/development.md)。

## 许可证

本仓库采用 [Apache-2.0](LICENSE) 许可证授权。引入第三方代码必须严格保留原始 LICENSE 与作者署名；具有活跃上游的第三方项目优先以 npm 依赖或 fork 方式引入，避免直接复制代码。皮肤、宠物美术素材与社区插件可能适用各自的第三方许可证，以下方来源登记与各资产目录声明为准。

### 来源与版权

<details>
<summary>第三方来源与版权登记（点击展开 · 插件 / 皮肤 / 宠物）</summary>

<br>

**插件**

- **本仓插件代码（packages/ 下 25 包）** — `dsh-task-board` 及其四个扩展、`dsh-agents` 及其四个 CLI Harness 适配器、`dsh-browser-view`、`dsh-win-bash`、`dsh-remote-bridge`、`dsh-ssh`、`dsh-web-settings`、`dsh-skill-explorer`、`dsh-market`、`dsh-plugin-manager`、`dsh-web-all`、`dsh-liangshen`、`dsh-session-id`、`dsh-usage`、`dsh-session-archive`、`dsh-i18n`、`dsh-diagrams` 等 25 个本仓包 — 本仓库原创（zhu1090093659），[Apache-2.0](LICENSE)。其中 `dsh-win-bash` 随包分发的 Git for Windows / MSYS2 运行时载荷许可证与来源清单见 [PROVENANCE.md](packages/dsh-win-bash/PROVENANCE.md)。
- **四个卫星仓包代码与资产** — `dsh-pet` 与 `dsh-skins`（包名 `@linxin666/dsh-client-ui-skin-center`）的 `package.json` 声明为 Apache-2.0；`dsh-presets`（`@linxin666/dsh-client-ui-preset-center`）与 `dsh-community-plugins`（`@linxin666/dsh-client-ui-community-plugins`）的 `package.json` 与 `LICENSE` 为 BSD-3-Clause。卫星包代码许可以及皮肤、宠物、预设、社区索引等随附资产的许可，均以各卫星仓的 `package.json`、`LICENSE` 与各资产目录声明为准。
- **dsh-liangshen 与 dsh-usage 部分来源** — 梁神模式 `agent.cordis.yml` 改编自 DeepSeek Harness 内置 Minimal、Standard 与 PTC 预设（MIT），工作区指令引用提示沿用 [xiaobright/dsh-anchored-standard](https://github.com/xiaobright/dsh-anchored-standard)（MIT）的实验结论（详见 [NOTICE](packages/dsh-liangshen/presets/liangshen/NOTICE)）；调度者规则出处记录见预设内 provenance 元数据。`dsh-usage` 内置中国法定节假日表取自 MIT 许可的 [chinese-holidays-node](https://github.com/bastengao/chinese-holidays-node) 年度数据（见 [holidays.ts](packages/dsh-usage/src/core/holidays.ts)）。
- **dsh-diagrams** — 随包分发 [mermaid](https://github.com/mermaid-js/mermaid) 运行库（MIT）：构建时从 npm `mermaid` 包复制到 `lib/assets/mermaid.min.js` 并由宿主路由按需伺服，仓库不提交第三方源码；本包自身代码为本仓库 Apache-2.0。
- **dsh-ssh** — 依据 [badseal/ssh-skill](https://github.com/badseal/ssh-skill) 的能力清单实现；代码为本仓库 Apache-2.0，上游能力清单归属 badseal/ssh-skill。
- **社区插件索引** — 299 项外部插件索引，来源、npm 包名与版权由各插件作者声明，登记于 [community.json](https://github.com/zhu1090093659/dsh-community-plugins/blob/main/community.json)，可在「设置 → 创意工坊」与 dsh-market.com 查看；聚合包不内置任何外部第三方插件 npm 依赖。

**皮肤（第三方作者或第三方素材）**

- **许可总原则** — 皮肤中心加载器代码的许可以 `dsh-skins` 仓库声明（`package.json` 与 `LICENSE`）为准；皮肤目录中的 68 款主题皮肤为独立资产作品，许可以各自目录内 `skin.json` 的 `license` / `attribution` 字段以及随附 `LICENSE` / `NOTICE` 文件为唯一准绳，公共许可文本索引见 [dsh-skins/licenses](https://github.com/zhu1090093659/dsh-skins/tree/main/licenses)，全部皮肤清单见 [dsh-skins/skins](https://github.com/zhu1090093659/dsh-skins/tree/main/skins)（仓库主页：[dsh-skins](https://github.com/zhu1090093659/dsh-skins)）。
- **CC BY-NC-SA 4.0（署名-非商业性使用-相同方式共享，仅限非商业）** — 包括 `maid-atelier`、`orca-link`（上游 [Small-tailqwq/dsh-deep-whale](https://github.com/Small-tailqwq/dsh-deep-whale)）、`phoebe-atelier`（[Theater-ahyeon/phoebe-atelier](https://github.com/Theater-ahyeon/phoebe-atelier)）、`whalechan-harness`（上游 [online111111/whalechan-dsh-theme](https://github.com/online111111/whalechan-dsh-theme)）、`whale-fantasy`、`whale-maid`、`abyssal-serenade`、`shuimo-danqing` 等在内的多款皮肤按 CC BY-NC-SA 4.0 发布，禁止商业使用并须保留完整署名链（详见各皮肤目录 `LICENSE` / `NOTICE`）。
- **游戏角色 IP 与个人非商业限制** — 多款皮肤含第三方游戏或角色同人素材：`miku` 角色初音未来版权归 Crypton Future Media（适用 Piapro Character License）、`furina`（角色芙宁娜版权归米哈游《原神》）、`phoebe-atelier`（角色菲比版权归库洛游戏《鸣潮》）、`war-thunder`（背景美术提取自 War Thunder 客户端，版权归 Gaijin Entertainment，仅限个人使用）、`verdandi`（游戏衍生美术仅限非商业同人使用）以及 `midnight-contract`（LicenseRef-Personal-NonCommercial-Artwork）。
- **宽松、公共领域与混合许可** — 部分皮肤采用 MIT、Apache-2.0、CC0 1.0 或 CC BY-SA 4.0 等许可（例如 `cyber-night` 与 `tokyo-night` 为 CC0 1.0、`future-window` 与 `ice-princess` 为 Apache-2.0、`blue-throated-bee-eater` 背景照片为 CC BY-SA 4.0、`frutiger-aero` / `ink-celadon` 等为 MIT）；同一皮肤内样式代码与背景图、字体可能分别适用不同许可（如 `claude` 样式 MIT、字体 SIL OFL 1.1），请以各目录声明为准。
- **待确认项与商用前核查** — 内置的 `blue-fantasy`（powerdog996（DreamSkin 社区）原作 × dsh-web 适配）等部分皮肤目录未附完整第三方许可声明或标注特定限制。**任何商业用途、二次分发或再发布前，请务必逐款查阅对应皮肤目录的 `skin.json` attribution 与 `LICENSE` / `NOTICE` 确认授权**。

**宠物（代码与美术资产）**

- **归属查询入口** — 宠物插件框架代码为 Apache-2.0；每只宠物的作者与许可证以各自 `pet.json` 中的 `author` / `license` 声明为准，完整第三方来源与许可原文统一登记于 [dsh-pet THIRD_PARTY_NOTICES.md](https://github.com/zhu1090093659/dsh-pet/blob/main/THIRD_PARTY_NOTICES.md)，各资产目录位于 [dsh-pet/assets](https://github.com/zhu1090093659/dsh-pet/tree/main/assets)。
- **MIT 许可贡献资产与鲸鱼装饰** — `ouo-neko` 由 Pessimist0906 创作（[PR #1118](https://github.com/zhu1090093659/dsh-web/pull/1118)，MIT）；`miku` 由 stushansusu（涂山苏苏）创作（[PR #1031](https://github.com/zhu1090093659/dsh-web/pull/1031)，MIT；角色初音未来的名称、形象与肖像权归 Crypton Future Media, INC.，受 Piapro Character License 约束）。`assets/decorations/whale` 鲸鱼挂件装饰帧基于 DeepSeek wordmark 衍生（DeepSeek wordmark 为 MIT 许可，衍生说明见 THIRD_PARTY_NOTICES.md）；鲸鱼娘基础宠物 `whale`（pet id `whale-girl`，清单许可 BSD-3-Clause）与 `whale-refined`（pet id `whale-girl-refined`，MIT，参考 DreamSkin「DeepSeek-鲸鱼娘」主题方向精修）以各自 `pet.json` 与包内 README 宠物表声明为准。
- **个人非商业使用限制资产** — `doro`（清单署名 11726，由 stushansusu 提交，[PR #1630](https://github.com/zhu1090093659/dsh-web/pull/1630)；系《胜利女神：妮姬》Dorothy 的非官方同人梗衍生，角色及相关权利归 SHIFT UP 所有，仅限个人非商业使用）；鲸鱼娘同人角色系列 `jyn` / `jyn-loli` / `jyn-foxtail`（清单署名 11726，与 stushansusu 为同一作者署名映射，非 DeepSeek 官方授权形象，通知中声明仅限个人非商业使用）；`deep-chan`（Daizhdd 贡献，`license: "Personal-Use-Only"`，非商业个人使用）。上述资产的 `pet.json` 许可字段或第三方通知中的非商业限制独立于插件代码许可适用，请勿出售或商用。
- **宠物获取渠道与其他宠物** — dsh-pet 仓库 `assets/` 目录共收录 12 只宠物，npm 包随附其中 4 只（`whale`、`whale-refined`、`ouo-neko`、`blue-throated-bee-eater`）与鲸鱼装饰挂件，`miku` 与 `starry-doll` 仅经创意工坊分发安装至 `$DSH_HOME/pets/<id>/`，其余宠物的具体获取渠道（工坊分发或随仓库提供）以 dsh-pet README「内置宠物」表为准。逐只作者与许可以各自 `pet.json` 及 [THIRD_PARTY_NOTICES.md](https://github.com/zhu1090093659/dsh-pet/blob/main/THIRD_PARTY_NOTICES.md) 为准（如 `blue-throated-bee-eater` 为 Apache-2.0，`long-niang` 龙娘与 `starry-doll` 星夜人偶均标注 CC-BY-NC-SA-4.0 非商业许可）；美术素材中的第三方角色 IP 权利与帧序列许可需区分看待。

</details>

## 贡献者

<!-- CONTRIBUTORS:START -->
<p align="center">
  <a href="https://github.com/zhu1090093659"><img src="https://github.com/zhu1090093659.png?size=64" width="48" height="48" alt="zhu1090093659" title="zhu1090093659" /></a>
  <a href="https://github.com/Aa728848"><img src="https://github.com/Aa728848.png?size=64" width="48" height="48" alt="Aa728848" title="Aa728848" /></a>
  <a href="https://github.com/stushansusu"><img src="https://github.com/stushansusu.png?size=64" width="48" height="48" alt="stushansusu" title="stushansusu" /></a>
  <a href="https://github.com/thinkmoon"><img src="https://github.com/thinkmoon.png?size=64" width="48" height="48" alt="thinkmoon" title="thinkmoon" /></a>
  <a href="https://github.com/sharkymew"><img src="https://github.com/sharkymew.png?size=64" width="48" height="48" alt="sharkymew" title="sharkymew" /></a>
  <a href="https://github.com/Nwflower"><img src="https://github.com/Nwflower.png?size=64" width="48" height="48" alt="Nwflower" title="Nwflower" /></a>
  <a href="https://github.com/Theater-ahyeon"><img src="https://github.com/Theater-ahyeon.png?size=64" width="48" height="48" alt="Theater-ahyeon" title="Theater-ahyeon" /></a>
  <a href="https://github.com/mkloveyy"><img src="https://github.com/mkloveyy.png?size=64" width="48" height="48" alt="mkloveyy" title="mkloveyy" /></a>
  <a href="https://github.com/Nath-Vikky"><img src="https://github.com/Nath-Vikky.png?size=64" width="48" height="48" alt="Nath-Vikky" title="Nath-Vikky" /></a>
  <a href="https://github.com/yezi4271"><img src="https://github.com/yezi4271.png?size=64" width="48" height="48" alt="yezi4271" title="yezi4271" /></a>
  <a href="https://github.com/whitelonng"><img src="https://github.com/whitelonng.png?size=64" width="48" height="48" alt="whitelonng" title="whitelonng" /></a>
  <a href="https://github.com/guomengjia618-dot"><img src="https://github.com/guomengjia618-dot.png?size=64" width="48" height="48" alt="guomengjia618-dot" title="guomengjia618-dot" /></a>
  <a href="https://github.com/Qiuner"><img src="https://github.com/Qiuner.png?size=64" width="48" height="48" alt="Qiuner" title="Qiuner" /></a>
  <a href="https://github.com/SnowNightt"><img src="https://github.com/SnowNightt.png?size=64" width="48" height="48" alt="SnowNightt" title="SnowNightt" /></a>
  <a href="https://github.com/suharvest"><img src="https://github.com/suharvest.png?size=64" width="48" height="48" alt="suharvest" title="suharvest" /></a>
  <a href="https://github.com/ch1bug"><img src="https://github.com/ch1bug.png?size=64" width="48" height="48" alt="ch1bug" title="ch1bug" /></a>
  <a href="https://github.com/chemmy-11"><img src="https://github.com/chemmy-11.png?size=64" width="48" height="48" alt="chemmy-11" title="chemmy-11" /></a>
  <a href="https://github.com/4evercool"><img src="https://github.com/4evercool.png?size=64" width="48" height="48" alt="4evercool" title="4evercool" /></a>
  <a href="https://github.com/Menghuan1918"><img src="https://github.com/Menghuan1918.png?size=64" width="48" height="48" alt="Menghuan1918" title="Menghuan1918" /></a>
  <a href="https://github.com/wingsky-1"><img src="https://github.com/wingsky-1.png?size=64" width="48" height="48" alt="wingsky-1" title="wingsky-1" /></a>
  <a href="https://github.com/JiewiW"><img src="https://github.com/JiewiW.png?size=64" width="48" height="48" alt="JiewiW" title="JiewiW" /></a>
  <a href="https://github.com/Qinling-Melon-Farmers"><img src="https://github.com/Qinling-Melon-Farmers.png?size=64" width="48" height="48" alt="Qinling-Melon-Farmers" title="Qinling-Melon-Farmers" /></a>
  <a href="https://github.com/PerryLink"><img src="https://github.com/PerryLink.png?size=64" width="48" height="48" alt="PerryLink" title="PerryLink" /></a>
  <a href="https://github.com/isdoge"><img src="https://github.com/isdoge.png?size=64" width="48" height="48" alt="isdoge" title="isdoge" /></a>
  <a href="https://github.com/Xeehho"><img src="https://github.com/Xeehho.png?size=64" width="48" height="48" alt="Xeehho" title="Xeehho" /></a>
  <a href="https://github.com/EricWang1358"><img src="https://github.com/EricWang1358.png?size=64" width="48" height="48" alt="EricWang1358" title="EricWang1358" /></a>
  <a href="https://github.com/skymecode"><img src="https://github.com/skymecode.png?size=64" width="48" height="48" alt="skymecode" title="skymecode" /></a>
  <a href="https://github.com/GreenLv"><img src="https://github.com/GreenLv.png?size=64" width="48" height="48" alt="GreenLv" title="GreenLv" /></a>
  <a href="https://github.com/oh-wang"><img src="https://github.com/oh-wang.png?size=64" width="48" height="48" alt="oh-wang" title="oh-wang" /></a>
  <a href="https://github.com/TiankunDai"><img src="https://github.com/TiankunDai.png?size=64" width="48" height="48" alt="TiankunDai" title="TiankunDai" /></a>
  <a href="https://github.com/Small-tailqwq"><img src="https://github.com/Small-tailqwq.png?size=64" width="48" height="48" alt="Small-tailqwq" title="Small-tailqwq" /></a>
  <a href="https://github.com/Grivn"><img src="https://github.com/Grivn.png?size=64" width="48" height="48" alt="Grivn" title="Grivn" /></a>
  <a href="https://github.com/ads4395-prog"><img src="https://github.com/ads4395-prog.png?size=64" width="48" height="48" alt="ads4395-prog" title="ads4395-prog" /></a>
  <a href="https://github.com/matriox1003"><img src="https://github.com/matriox1003.png?size=64" width="48" height="48" alt="matriox1003" title="matriox1003" /></a>
  <a href="https://github.com/spacexun2"><img src="https://github.com/spacexun2.png?size=64" width="48" height="48" alt="spacexun2" title="spacexun2" /></a>
  <a href="https://github.com/xiaoyuyu6420"><img src="https://github.com/xiaoyuyu6420.png?size=64" width="48" height="48" alt="xiaoyuyu6420" title="xiaoyuyu6420" /></a>
  <a href="https://github.com/z953218350"><img src="https://github.com/z953218350.png?size=64" width="48" height="48" alt="z953218350" title="z953218350" /></a>
  <a href="https://github.com/LittleDarkZero"><img src="https://github.com/LittleDarkZero.png?size=64" width="48" height="48" alt="LittleDarkZero" title="LittleDarkZero" /></a>
  <a href="https://github.com/taekchef"><img src="https://github.com/taekchef.png?size=64" width="48" height="48" alt="taekchef" title="taekchef" /></a>
  <a href="https://github.com/guo6x"><img src="https://github.com/guo6x.png?size=64" width="48" height="48" alt="guo6x" title="guo6x" /></a>
  <a href="https://github.com/YEYUbaka"><img src="https://github.com/YEYUbaka.png?size=64" width="48" height="48" alt="YEYUbaka" title="YEYUbaka" /></a>
  <a href="https://github.com/web-flow"><img src="https://github.com/web-flow.png?size=64" width="48" height="48" alt="web-flow" title="web-flow" /></a>
  <a href="https://github.com/DDDMUC"><img src="https://github.com/DDDMUC.png?size=64" width="48" height="48" alt="DDDMUC" title="DDDMUC" /></a>
  <a href="https://github.com/Abyss-Seeker"><img src="https://github.com/Abyss-Seeker.png?size=64" width="48" height="48" alt="Abyss-Seeker" title="Abyss-Seeker" /></a>
  <a href="https://github.com/JsonFish"><img src="https://github.com/JsonFish.png?size=64" width="48" height="48" alt="JsonFish" title="JsonFish" /></a>
  <a href="https://github.com/dickpy"><img src="https://github.com/dickpy.png?size=64" width="48" height="48" alt="dickpy" title="dickpy" /></a>
  <a href="https://github.com/suyicon"><img src="https://github.com/suyicon.png?size=64" width="48" height="48" alt="suyicon" title="suyicon" /></a>
  <a href="https://github.com/xohmai"><img src="https://github.com/xohmai.png?size=64" width="48" height="48" alt="xohmai" title="xohmai" /></a>
  <a href="https://github.com/online111111"><img src="https://github.com/online111111.png?size=64" width="48" height="48" alt="online111111" title="online111111" /></a>
  <a href="https://github.com/BlessedWithLuck1105"><img src="https://github.com/BlessedWithLuck1105.png?size=64" width="48" height="48" alt="BlessedWithLuck1105" title="BlessedWithLuck1105" /></a>
  <a href="https://github.com/Richard-Peng402"><img src="https://github.com/Richard-Peng402.png?size=64" width="48" height="48" alt="Richard-Peng402" title="Richard-Peng402" /></a>
  <a href="https://github.com/Zacklinkk"><img src="https://github.com/Zacklinkk.png?size=64" width="48" height="48" alt="Zacklinkk" title="Zacklinkk" /></a>
  <a href="https://github.com/bin-bash-dev"><img src="https://github.com/bin-bash-dev.png?size=64" width="48" height="48" alt="bin-bash-dev" title="bin-bash-dev" /></a>
  <a href="https://github.com/Noob-stupid"><img src="https://github.com/Noob-stupid.png?size=64" width="48" height="48" alt="Noob-stupid" title="Noob-stupid" /></a>
  <a href="https://github.com/weike-zhang"><img src="https://github.com/weike-zhang.png?size=64" width="48" height="48" alt="weike-zhang" title="weike-zhang" /></a>
  <a href="https://github.com/liiydong"><img src="https://github.com/liiydong.png?size=64" width="48" height="48" alt="liiydong" title="liiydong" /></a>
  <a href="https://github.com/logan0116"><img src="https://github.com/logan0116.png?size=64" width="48" height="48" alt="logan0116" title="logan0116" /></a>
  <a href="https://github.com/nicecx"><img src="https://github.com/nicecx.png?size=64" width="48" height="48" alt="nicecx" title="nicecx" /></a>
  <a href="https://github.com/nickkkkkk123123"><img src="https://github.com/nickkkkkk123123.png?size=64" width="48" height="48" alt="nickkkkkk123123" title="nickkkkkk123123" /></a>
  <a href="https://github.com/lpreterite"><img src="https://github.com/lpreterite.png?size=64" width="48" height="48" alt="lpreterite" title="lpreterite" /></a>
  <a href="https://github.com/Jamsharden"><img src="https://github.com/Jamsharden.png?size=64" width="48" height="48" alt="Jamsharden" title="Jamsharden" /></a>
  <a href="https://github.com/neystan"><img src="https://github.com/neystan.png?size=64" width="48" height="48" alt="neystan" title="neystan" /></a>
  <a href="https://github.com/qzhqzh"><img src="https://github.com/qzhqzh.png?size=64" width="48" height="48" alt="qzhqzh" title="qzhqzh" /></a>
  <a href="https://github.com/rainow"><img src="https://github.com/rainow.png?size=64" width="48" height="48" alt="rainow" title="rainow" /></a>
  <a href="https://github.com/rongxingda"><img src="https://github.com/rongxingda.png?size=64" width="48" height="48" alt="rongxingda" title="rongxingda" /></a>
  <a href="https://github.com/lemonmmice"><img src="https://github.com/lemonmmice.png?size=64" width="48" height="48" alt="lemonmmice" title="lemonmmice" /></a>
  <a href="https://github.com/kyrie204"><img src="https://github.com/kyrie204.png?size=64" width="48" height="48" alt="kyrie204" title="kyrie204" /></a>
  <a href="https://github.com/kop022"><img src="https://github.com/kop022.png?size=64" width="48" height="48" alt="kop022" title="kop022" /></a>
  <a href="https://github.com/wang-kaopu"><img src="https://github.com/wang-kaopu.png?size=64" width="48" height="48" alt="wang-kaopu" title="wang-kaopu" /></a>
  <a href="https://github.com/dongwenxiu83-web"><img src="https://github.com/dongwenxiu83-web.png?size=64" width="48" height="48" alt="dongwenxiu83-web" title="dongwenxiu83-web" /></a>
  <a href="https://github.com/heyizhiyuan"><img src="https://github.com/heyizhiyuan.png?size=64" width="48" height="48" alt="heyizhiyuan" title="heyizhiyuan" /></a>
  <a href="https://github.com/codesheep54433"><img src="https://github.com/codesheep54433.png?size=64" width="48" height="48" alt="codesheep54433" title="codesheep54433" /></a>
  <a href="https://github.com/Chimney"><img src="https://github.com/Chimney.png?size=64" width="48" height="48" alt="Chimney" title="Chimney" /></a>
  <a href="https://github.com/aleXela17"><img src="https://github.com/aleXela17.png?size=64" width="48" height="48" alt="aleXela17" title="aleXela17" /></a>
  <a href="https://github.com/viplocco"><img src="https://github.com/viplocco.png?size=64" width="48" height="48" alt="viplocco" title="viplocco" /></a>
  <a href="https://github.com/JAVA-LW"><img src="https://github.com/JAVA-LW.png?size=64" width="48" height="48" alt="JAVA-LW" title="JAVA-LW" /></a>
  <a href="https://github.com/AngleNaris"><img src="https://github.com/AngleNaris.png?size=64" width="48" height="48" alt="AngleNaris" title="AngleNaris" /></a>
  <a href="https://github.com/ShiroEirin"><img src="https://github.com/ShiroEirin.png?size=64" width="48" height="48" alt="ShiroEirin" title="ShiroEirin" /></a>
  <a href="https://github.com/zxkk97984-creator"><img src="https://github.com/zxkk97984-creator.png?size=64" width="48" height="48" alt="zxkk97984-creator" title="zxkk97984-creator" /></a>
  <a href="https://github.com/yiyueawa"><img src="https://github.com/yiyueawa.png?size=64" width="48" height="48" alt="yiyueawa" title="yiyueawa" /></a>
  <a href="https://github.com/wertyq111"><img src="https://github.com/wertyq111.png?size=64" width="48" height="48" alt="wertyq111" title="wertyq111" /></a>
  <a href="https://github.com/zbsph"><img src="https://github.com/zbsph.png?size=64" width="48" height="48" alt="zbsph" title="zbsph" /></a>
  <a href="https://github.com/yufengnigel"><img src="https://github.com/yufengnigel.png?size=64" width="48" height="48" alt="yufengnigel" title="yufengnigel" /></a>
  <a href="https://github.com/yongshuai0314"><img src="https://github.com/yongshuai0314.png?size=64" width="48" height="48" alt="yongshuai0314" title="yongshuai0314" /></a>
  <a href="https://github.com/yindf"><img src="https://github.com/yindf.png?size=64" width="48" height="48" alt="yindf" title="yindf" /></a>
  <a href="https://github.com/xiaobin"><img src="https://github.com/xiaobin.png?size=64" width="48" height="48" alt="xiaobin" title="xiaobin" /></a>
  <a href="https://github.com/wszhoho"><img src="https://github.com/wszhoho.png?size=64" width="48" height="48" alt="wszhoho" title="wszhoho" /></a>
  <a href="https://github.com/wsy222"><img src="https://github.com/wsy222.png?size=64" width="48" height="48" alt="wsy222" title="wsy222" /></a>
  <a href="https://github.com/wig123"><img src="https://github.com/wig123.png?size=64" width="48" height="48" alt="wig123" title="wig123" /></a>
  <a href="https://github.com/v833"><img src="https://github.com/v833.png?size=64" width="48" height="48" alt="v833" title="v833" /></a>
  <a href="https://github.com/user-A100"><img src="https://github.com/user-A100.png?size=64" width="48" height="48" alt="user-A100" title="user-A100" /></a>
  <a href="https://github.com/tr1v3r"><img src="https://github.com/tr1v3r.png?size=64" width="48" height="48" alt="tr1v3r" title="tr1v3r" /></a>
  <a href="https://github.com/starryrbs"><img src="https://github.com/starryrbs.png?size=64" width="48" height="48" alt="starryrbs" title="starryrbs" /></a>
  <a href="https://github.com/SnowCrescenter-tech"><img src="https://github.com/SnowCrescenter-tech.png?size=64" width="48" height="48" alt="SnowCrescenter-tech" title="SnowCrescenter-tech" /></a>
  <a href="https://github.com/slywalker2006"><img src="https://github.com/slywalker2006.png?size=64" width="48" height="48" alt="slywalker2006" title="slywalker2006" /></a>
  <a href="https://github.com/Sivan757"><img src="https://github.com/Sivan757.png?size=64" width="48" height="48" alt="Sivan757" title="Sivan757" /></a>
  <a href="https://github.com/sclass53"><img src="https://github.com/sclass53.png?size=64" width="48" height="48" alt="sclass53" title="sclass53" /></a>
  <a href="https://github.com/activeing123"><img src="https://github.com/activeing123.png?size=64" width="48" height="48" alt="activeing123" title="activeing123" /></a>
  <a href="https://github.com/QIU0826"><img src="https://github.com/QIU0826.png?size=64" width="48" height="48" alt="QIU0826" title="QIU0826" /></a>
  <a href="https://github.com/PcHeN0720"><img src="https://github.com/PcHeN0720.png?size=64" width="48" height="48" alt="PcHeN0720" title="PcHeN0720" /></a>
  <a href="https://github.com/OctKwong30"><img src="https://github.com/OctKwong30.png?size=64" width="48" height="48" alt="OctKwong30" title="OctKwong30" /></a>
  <a href="https://github.com/Moeblack"><img src="https://github.com/Moeblack.png?size=64" width="48" height="48" alt="Moeblack" title="Moeblack" /></a>
  <a href="https://github.com/Lem0nTea2002"><img src="https://github.com/Lem0nTea2002.png?size=64" width="48" height="48" alt="Lem0nTea2002" title="Lem0nTea2002" /></a>
  <a href="https://github.com/LHMQ878"><img src="https://github.com/LHMQ878.png?size=64" width="48" height="48" alt="LHMQ878" title="LHMQ878" /></a>
  <a href="https://github.com/jcaiagent7143-ui"><img src="https://github.com/jcaiagent7143-ui.png?size=64" width="48" height="48" alt="jcaiagent7143-ui" title="jcaiagent7143-ui" /></a>
  <a href="https://github.com/JUANWANG-BUAA"><img src="https://github.com/JUANWANG-BUAA.png?size=64" width="48" height="48" alt="JUANWANG-BUAA" title="JUANWANG-BUAA" /></a>
  <a href="https://github.com/Izgenlre"><img src="https://github.com/Izgenlre.png?size=64" width="48" height="48" alt="Izgenlre" title="Izgenlre" /></a>
  <a href="https://github.com/NuCl34R"><img src="https://github.com/NuCl34R.png?size=64" width="48" height="48" alt="NuCl34R" title="NuCl34R" /></a>
  <a href="https://github.com/HAN102300"><img src="https://github.com/HAN102300.png?size=64" width="48" height="48" alt="HAN102300" title="HAN102300" /></a>
  <a href="https://github.com/superman32432432"><img src="https://github.com/superman32432432.png?size=64" width="48" height="48" alt="superman32432432" title="superman32432432" /></a>
  <a href="https://github.com/FoolishWiser"><img src="https://github.com/FoolishWiser.png?size=64" width="48" height="48" alt="FoolishWiser" title="FoolishWiser" /></a>
  <a href="https://github.com/farobute"><img src="https://github.com/farobute.png?size=64" width="48" height="48" alt="farobute" title="farobute" /></a>
  <a href="https://github.com/DavidWanm"><img src="https://github.com/DavidWanm.png?size=64" width="48" height="48" alt="DavidWanm" title="DavidWanm" /></a>
  <a href="https://github.com/DamonKoy"><img src="https://github.com/DamonKoy.png?size=64" width="48" height="48" alt="DamonKoy" title="DamonKoy" /></a>
  <a href="https://github.com/aexachao"><img src="https://github.com/aexachao.png?size=64" width="48" height="48" alt="aexachao" title="aexachao" /></a>
  <a href="https://github.com/ch3n4y"><img src="https://github.com/ch3n4y.png?size=64" width="48" height="48" alt="ch3n4y" title="ch3n4y" /></a>
  <a href="https://github.com/Beverly621"><img src="https://github.com/Beverly621.png?size=64" width="48" height="48" alt="Beverly621" title="Beverly621" /></a>
  <a href="https://github.com/AmethystLuna"><img src="https://github.com/AmethystLuna.png?size=64" width="48" height="48" alt="AmethystLuna" title="AmethystLuna" /></a>
  <a href="https://github.com/AlfredChaos"><img src="https://github.com/AlfredChaos.png?size=64" width="48" height="48" alt="AlfredChaos" title="AlfredChaos" /></a>
  <a href="https://github.com/Aik358"><img src="https://github.com/Aik358.png?size=64" width="48" height="48" alt="Aik358" title="Aik358" /></a>
  <a href="https://github.com/Zhiyi-Zhao"><img src="https://github.com/Zhiyi-Zhao.png?size=64" width="48" height="48" alt="Zhiyi-Zhao" title="Zhiyi-Zhao" /></a>
  <a href="https://github.com/liaoyonghong"><img src="https://github.com/liaoyonghong.png?size=64" width="48" height="48" alt="liaoyonghong" title="liaoyonghong" /></a>
  <a href="https://github.com/YeqingTang"><img src="https://github.com/YeqingTang.png?size=64" width="48" height="48" alt="YeqingTang" title="YeqingTang" /></a>
  <a href="https://github.com/cncolder"><img src="https://github.com/cncolder.png?size=64" width="48" height="48" alt="cncolder" title="cncolder" /></a>
  <a href="https://github.com/great-man2096"><img src="https://github.com/great-man2096.png?size=64" width="48" height="48" alt="great-man2096" title="great-man2096" /></a>
  <a href="https://github.com/Starfie1d1272"><img src="https://github.com/Starfie1d1272.png?size=64" width="48" height="48" alt="Starfie1d1272" title="Starfie1d1272" /></a>
  <a href="https://github.com/WyxBUPT-22"><img src="https://github.com/WyxBUPT-22.png?size=64" width="48" height="48" alt="WyxBUPT-22" title="WyxBUPT-22" /></a>
  <a href="https://github.com/Wike-CHI"><img src="https://github.com/Wike-CHI.png?size=64" width="48" height="48" alt="Wike-CHI" title="Wike-CHI" /></a>
  <a href="https://github.com/CCMKCCMK"><img src="https://github.com/CCMKCCMK.png?size=64" width="48" height="48" alt="CCMKCCMK" title="CCMKCCMK" /></a>
  <a href="https://github.com/wanpan11"><img src="https://github.com/wanpan11.png?size=64" width="48" height="48" alt="wanpan11" title="wanpan11" /></a>
  <a href="https://github.com/Walvez"><img src="https://github.com/Walvez.png?size=64" width="48" height="48" alt="Walvez" title="Walvez" /></a>
  <a href="https://github.com/Volta-ln"><img src="https://github.com/Volta-ln.png?size=64" width="48" height="48" alt="Volta-ln" title="Volta-ln" /></a>
  <a href="https://github.com/UnusWhite"><img src="https://github.com/UnusWhite.png?size=64" width="48" height="48" alt="UnusWhite" title="UnusWhite" /></a>
  <a href="https://github.com/Ultroncn"><img src="https://github.com/Ultroncn.png?size=64" width="48" height="48" alt="Ultroncn" title="Ultroncn" /></a>
  <a href="https://github.com/Twelveeee"><img src="https://github.com/Twelveeee.png?size=64" width="48" height="48" alt="Twelveeee" title="Twelveeee" /></a>
  <a href="https://github.com/Tinger-X"><img src="https://github.com/Tinger-X.png?size=64" width="48" height="48" alt="Tinger-X" title="Tinger-X" /></a>
  <a href="https://github.com/mrSutivu"><img src="https://github.com/mrSutivu.png?size=64" width="48" height="48" alt="mrSutivu" title="mrSutivu" /></a>
  <a href="https://github.com/Signalight"><img src="https://github.com/Signalight.png?size=64" width="48" height="48" alt="Signalight" title="Signalight" /></a>
  <a href="https://github.com/Scotlight"><img src="https://github.com/Scotlight.png?size=64" width="48" height="48" alt="Scotlight" title="Scotlight" /></a>
  <a href="https://github.com/NikolaFC"><img src="https://github.com/NikolaFC.png?size=64" width="48" height="48" alt="NikolaFC" title="NikolaFC" /></a>
  <a href="https://github.com/RINGOLINK"><img src="https://github.com/RINGOLINK.png?size=64" width="48" height="48" alt="RINGOLINK" title="RINGOLINK" /></a>
</p>
<p align="center">
  <sub><a href="https://github.com/zhu1090093659/dsh-web/graphs/contributors">查看全部贡献者</a></sub>
</p>
<!-- CONTRIBUTORS:END -->

<div align="center">

**喜欢这个项目？点个 Star。**

[报告 Bug](https://github.com/zhu1090093659/dsh-web/issues) · [请求功能](https://github.com/zhu1090093659/dsh-web/issues) · [查看 Releases](https://github.com/zhu1090093659/dsh-web/releases)

</div>
