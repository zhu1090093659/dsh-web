# dsh-web · DeepSeek Harness (DSH) Web GUI 插件与主题全家桶

中文 | [English](README.en.md)

dsh-web 是面向 DeepSeek Harness（DSH）Web GUI、DeepSeek 网页版与官方桌面客户端（DeepSeek Desktop）的模块化插件生态与 AI 智能体开发工作台（涵盖 25 个主仓家族包与 4 个卫星仓包，共 29 个公开发布的 `@linxin666/dsh-*` 模块）。全面适配 DeepSeek V4.1 系列等前沿推理与编程大模型及多供应商生态，为开发者与重度用户提供自主任务自动化看板（父卡自治派发子任务与 Cron 定时调度）、梁神模式（极简 Persona、PTC 程序化工具传输与零缓存失效按需分页）、智能体小队（可复用成员定义、整队 Agent Teams 协同与外部 CLI Harness 委派）、实时浏览器视图（右侧栏 CDP 实时投屏与网页交互自动化）、手机 App 远程访问、Web SSH 终端与 Linux 集群运维、全量会话检索与归档管理、Token 用量与成本监控（含 Token 银行），以及一站式主题皮肤与桌面宠物工坊（dsh-market.com）。用户既可以通过官方 profile 机制将插件全家桶一键挂载至已有的 `dsh web` 实例，也可以直接在官方 DeepSeek Harness 桌面客户端中开箱即用。

<p align="center">
  <img src="docs/dsh-web-banner.zh.jpg" alt="dsh-web — DeepSeek Harness (DSH) Web GUI 插件全家桶与 AI 智能体工作台架构图（任务看板、手机远程、SSH 运维、Token 统计、主题皮肤）" width="100%">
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
  <a href="https://www.npmjs.com/package/@deepseek-ai/dsh"><img src="https://img.shields.io/badge/DSH-%3E%3D0.3.0--rc.2-4c6ef5?style=flat-square&amp;labelColor=454a54" alt="DSH"></a>
  &nbsp;
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="License">
</p>

<p align="center">
  <strong>DeepSeek Harness（DSH）Web 插件生态 · 模块化智能体工作台</strong><br>
  <em>全功能 Web UI · 任务自动化看板 · 梁神模式 · 智能体小队 · 实时浏览器视图 · 手机 App 远程访问 · Web SSH 运维 · Token 成本统计 · 视觉工坊</em>
</p>

<div align="center">

[赞助商](#赞助商) · [是什么](#是什么) · [官方桌面客户端](#官方桌面客户端) · [创意工坊](#创意工坊dsh-marketcom) · [功能插件](#功能插件) · [皮肤](#皮肤) · [快速上手](#快速上手) · [兼容性与运行环境](#兼容性与运行环境) · [常见问题](#常见问题) · [已知限制](#已知限制) · [社区](#社区) · [商务合作](#商务合作)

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

原生 DeepSeek Harness Web 提供了核心的对话交互与工具调用能力，但在多任务并发调度、长程后台执行、移动端协同以及工程化开发运维方面仍有扩展空间。

dsh-web 通过官方 profile 机制挂载到 `dsh web`，零修改侵入官方源码，为用户提供完整的模块化扩展体系：
- **工程运维与协同插件**：涵盖长程自动化任务看板（父卡自治派发子任务与定时调度）、梁神模式（极简 Persona、PTC 代码运行传输与敏捷调度纪律）、智能体小队（可复用成员定义、整队 Agent Teams 协同与外部 CLI Harness 委派）、实时浏览器视图（右侧栏 CDP 实时投屏与 11 项浏览器工具）、手机 App 远程访问、SSH 终端与集群运维及全量会话归档管理；
- **视觉主题与资产解耦**：功能插件与样式资产完全分离。皮肤插件负责底层渲染，多样化的主题皮肤（含样式、贴图与动态特效）以及桌面宠物可通过 [DSH 创意工坊](#创意工坊dsh-marketcom)自由安装；
- **全家桶聚合与按需组合**：既支持通过 `@linxin666/dsh-web-all` 聚合包一键安装完整功能，也支持按需单独安装特定插件。聚合包预集成家族全部功能插件，详见[插件全家桶使用指南](packages/dsh-web-all/README.zh.md)。

![DeepSeek Harness Web GUI 配合 dsh-web 插件全家桶的工作台主界面展示（任务看板、梁神模式、智能体小队与主题皮肤）](docs/screenshots/13-hero-main.png)

| 核心能力与场景 | 原生 dsh web | dsh-web 全家桶优势 |
| --- | --- | --- |
| Agent 预设与执行纪律 | 仅官方标准预设（Standard / Minimal 等），静态上下文开销大 | 官方预设 + 创意工坊社区预设 + 梁神模式（极简 Persona 约束、PTC 程序化工具传输、按需工具族温和分页、关键事实登记簿与老虎机拨杆） |
| 智能体小队与团队编排 | 仅单次会话内临时子代理调用 | 可复用小队与成员定义（预设/权限/模型/思考档位/系统提示词简报）+ 整队 Agent Teams 协同运行与实时状态投影 + 10 项 `squads_*` / `squad_member_*` 原生工具 + Claude Code / Codex / Kimi Code / Antigravity CLI Harness 子插件（本机或经 `dsh-ssh` 远端委派；持久流式会话、实时进度、追加消息、取消与自动/手动权限审批） |
| 实时浏览器视图与视觉交互 | 无可视化受控浏览器视图 | 右侧栏 CDP 实时投屏标签页 + 默认隔离 Chromium 与真实已登录浏览器接管 + 11 项 `browser_*` 交互与无损区域截图工具 |
| 自动化任务看板 | 无 | Host 权威 Schema v7 五列看板 + 树状子任务与父卡自治派发 + 卡片多模态附件 + 离线 Cron/单次定时与防休眠电源保护 + GitHub / Team Hub / 手机远端 / SSH 远端四扩展 + 8 项模型原生工具面 |
| 手机 App 远程访问 | 仅限本机浏览器 | 手机 App 扫码直连、协议 v1 WebSocket 实时流式交互、公网中继/隧道与局域网接入 |
| 远程服务器运维 | 无 | 多设备远程项目聚合与增量会话回传、网页版 SSH 终端 (xterm.js)、SFTP 文件传输、端口转发隧道与集群批量命令 |
| Token 用量与成本监控 | 无 | 每日 Token 消耗明细、多供应商余额查询预警、套餐使用进度与 Token 银行鲸元券 |
| 会话检索与生命周期归档 | 会话列表简单堆积 | 全量会话多维检索与过滤、批量归档导出、级联物理删除与自动化生命周期清理策略 |
| 主题皮肤与个性化视觉 | 仅单一默认主题 | 内置经典 Blue Fantasy 暗黑护眼沉浸皮肤，创意工坊提供 Wallpaper Engine 动态壁纸与互动桌面宠物 |

### 按使用场景快速选择扩展方案

| 核心使用场景与用户需求 | 推荐解决方案与能力 | 快速入口 |
| --- | --- | --- |
| 打造 24/7 无人值守 AI 研发流水线，通过 Cron/单次定时巡检、树状子任务父卡自治派发或 Issue 自动修复提 PR | 任务看板：Host 权威后台调度、树状子任务与父卡自治派发、GitHub / Team Hub / 手机远端 / SSH 远端扩展、防休眠电源守护 | [任务看板与 cron 定时执行](packages/dsh-task-board/README.zh.md) |
| 追求极致编码推理效率与超低上下文开销，需要极简 Prompt、程序化工具调用（PTC）与严苛 Agent 调度/工作纪律 | 梁神模式：极简 Persona、run_code 程序化传输、按需工具族温和分页、关键事实登记簿与老虎机拨杆开关 | [梁神模式预设与 PTC 传输](packages/dsh-liangshen/README.zh.md) |
| 组建可复用的专业 AI 成员与智能体小队，按需单独点播成员会话或以 Agent Teams 整队协同攻坚 | 智能体小队：可复用成员定义（预设/权限/模型/思考档位/简报）、整队协同运行与实时状态投影、10 项模型原生工具、外部 CLI Harness 持久流式会话（本机或 `dsh-ssh` 远端，原生工具卡片与会话/小队面板实时进度、追加消息、取消与权限审批） | [智能体小队与整队运行](packages/dsh-agents/README.zh.md) |
| 在对话右侧实时观看 Agent 驱动的 Chromium 画面，执行网页交互测试、DOM 快照或复用本机已登录浏览器 | 实时浏览器视图：右侧栏 CDP 实时投屏、隔离 Chromium 与真实浏览器接管、11 项交互与无损区域截图工具 | [实时浏览器视图与 CDP 控制](packages/dsh-browser-view/README.zh.md) |
| 在手机上通过协议 v1 远程访问与控制 DeepSeek Harness | 手机 App 远程访问：协议 v1 WebSocket、会话流式响应、入站网关与公网/局域网接入 | [手机 App 远程访问](packages/dsh-remote-bridge/README.zh.md) |
| 聚合多台 SSH 设备上的项目与会话到本机左侧栏，或委派 AI 执行远程服务器运维、SFTP 传输与 SSH 终端交互 | SSH 运维与多设备项目聚合：左侧栏设备选择下拉入口、多机项目聚合与增量会话回传、Web 终端 (xterm.js)、SFTP、隧道与集群命令 | [SSH 多设备项目聚合与终端运维](packages/dsh-ssh/README.zh.md) |
| 监控 DeepSeek API 及主流大模型 Token 消耗明细、查询供应商账户余额预警或套餐进度 | 使用统计：每日消耗明细、余额查询、账单估算、套餐追踪与 Token 银行鲸元券 | [用量统计与 Token 银行](packages/dsh-usage/README.zh.md) |
| 历史会话堆积难以快速定位，需要全量多维搜索过滤、批量归档、级联清理或数据备份 | 会话归档管理器：多维搜索过滤、批量归档与级联清理、自动化生命周期策略 | [全量会话归档管理](packages/dsh-session-archive/README.zh.md) |
| 打造个性化界面外观，更换深色护眼主题、Wallpaper Engine 动态壁纸或互动桌面宠物 | 创意工坊与皮肤中心：Blue Fantasy 经典暗色内置，海量皮肤、动态壁纸与桌宠 | [浏览 DSH 创意工坊](https://dsh-market.com) |
| 在官方桌面客户端（DeepSeek Harness Desktop）中开箱即用本扩展生态 | 官方桌面客户端：支持直接通过客户端内置插件管理一键安装本全家桶 | [官方桌面客户端安装说明](#官方桌面客户端) |
| 为已有的 DeepSeek Harness CLI / Web 环境一键安装插件全家桶 | 快速上手：一行命令通过 npm 或 GitHub 仓库地址直接安装 | [插件安装快速上手](#快速上手) |

## 官方桌面客户端

对于希望直接使用独立桌面应用的用户，推荐下载并使用官方发布的 DeepSeek Harness 桌面客户端（DeepSeek Harness Desktop）。

官方桌面客户端与 `dsh web` 共用 `~/.dsh` 数据目录，其 profile 为 `desktop`。由于官方桌面客户端对 `desktop` profile 实行应用内专管（外部 CLI 会限制对 `desktop` profile 的修改），安装本插件全家桶时请直接在桌面客户端内进行：

1. 打开官方桌面客户端，进入“设置”中的“插件”页面（或左侧导航栏的插件入口）；
2. 在插件管理界面的安装输入框中，输入插件全家桶包名 `@linxin666/dsh-web-all`（或 `@linxin666/dsh-web-all@latest`），点击安装；
3. 安装完成后重启客户端，即可在客户端中使用任务看板、主题皮肤、远程控制等全套插件能力。

## 创意工坊（dsh-market.com）

[创意工坊](https://dsh-market.com) 是 DSH 生态的一站式资产分发平台，当前汇聚 66 款主题皮肤（含 Wallpaper Engine 动态壁纸）、12 只互动桌面宠物、152 项社区插件索引与 33 个社区 Agent 预设（并向官方插件市场输出含 142 项带版本条目的 Format 1 索引 `manifest/plugin-market-index.json`）。所有项目按照真实设备点赞热度排序，皮肤支持即时试穿预览，插件提供一键安装命令。经典的 Blue Fantasy 蓝色幻想随皮肤插件内置，其余主题皮肤与宠物资产均可在工坊浏览、查看源代码并按需安装。在 Web GUI 的“创意工坊”设置卡中可直接浏览线上清单，皮肤与宠物可一键下载至 DSH 主目录并在对应设置页选用；社区预设下载至本地预设库，启用后即可在“设置 → Agent 预设”中用于新建会话。

![DeepSeek Harness 创意工坊 dsh-market.com — 主题皮肤、桌面宠物与社区插件市场](docs/screenshots/31-market-home.png)

创意工坊站点为本仓库的组成部分：前端为纯静态构建，由构建脚本 `scripts/market-build` 依据 `skin.json`、`pet.json`、`community.json` 与 `presets/` 等数据源自动生成（同步产出 `manifest/plugin-market-index.json`）；点赞等动态能力由 Cloudflare Workers 边缘函数与 D1 数据库提供支持（遵循单设备单票限制，Turnstile 人机校验防护），代码合入 `dev` 分支并触及市场路径后自动触发持续集成部署。

创意工坊旨在建立开放透明的社区生态，方便开发者分享作品并让用户自由选择所需扩展。

## 功能插件

### 任务看板（Task Board · 企业级后台长程执行引擎与多 Agent 自动化流水线）

通过侧边栏“任务看板”进入（详见 [dsh-task-board README](packages/dsh-task-board/README.zh.md)）。任务看板不仅仅是一个可视化卡片界面，更是 DeepSeek Harness 官方 Web GUI 与桌面客户端中的**宿主权威后台长程执行与多 Agent 自动化调度引擎**。任务按“待规划、待办、进行中、已完成、已失败”五列进行全生命周期管理，支持项目分区、粘贴文本 AI 解析、按次执行内容快照与结算后编辑复跑，以及卡片多模态附件（每卡最多 8 个图片或文件附件，经官方附件存储 SHA256 核验，执行时图片作为多模态部件入队、文件以只读路径注入），以 Schema v7 事务账本为权威持久化核心，真正实现了长程任务从拆解、父卡自治派发到外部成果闭环的全流程自动化：

- **宿主权威后台驱动与 7x24 小时离线无人值守**：区别于传统仅在前端网页轮询的脆弱看板，所有卡片流转、调度触发与执行监控完全由 DSH 后端 Host 进程作为唯一权威驱动。支持循环 5 字段 Cron 表达式（绑定 IANA 时区与可选 `maxRuns` 次数预算）与单次未来时刻（`once`）两类定时计划；浏览器仅为异步视图，关闭网页标签页、熄灭屏幕或断开网络，后台智能体会话照常并发执行与原子落盘结算。内置跨平台防休眠电源管理（macOS `caffeinate`、Windows `ES_SYSTEM_REQUIRED`、带有 systemd-logind 的 Linux `systemd-inhibit`），允许显示器正常关闭的同时阻止整机因闲置休眠，确保夜间无人值守巡检与流水线准时打卡。
- **树状子任务与父卡自治派发（Subtask Trees & Autonomous Parent Dispatch）**：复杂工程目标可拆解为 1 至 3 层树状子任务（内置环路与深度护栏）。执行任意卡片只为该卡片自身开启**唯一一个**会话，Host 绝不为子任务批量派生独立会话；当执行的卡片存在未完成后代时，Host 自动在本次运行中强制切入 `liangshen`（梁神模式）调度者预设，并在启动 Prompt 中注入未完成子卡清单，由父会话通过 `task_board_get` 逐张读取子卡详情、按依赖顺序通过 `subagent` 自治派发（互不依赖的子任务并发执行），完工前调用 `task_board_manage({ action: 'record-external-outcome' })` 一次性回填各子卡结论（未显式回填的后代由 Host 在父卡终结时幂等兜底结算）。多张独立卡片在同一时刻触发时，由受控准入队列（`runLaunchWidth`，1 至 16，默认 3）治理并发创建会话的宽度。
- **GitHub Issues、云端团队协作、手机远端与 SSH 远端四路扩展**：通过标准外部提供方契约无缝挂载四大官方扩展：[dsh-client-ui-task-board-github](packages/dsh-task-board-github/README.zh.md) 实现任务看板与 GitHub Issues / PR 状态的双向实时同步，远端 Issue 自动入列驱动 Agent 定位修复、运行测试、创建关联 PR 并在合并后自动关单；[dsh-client-ui-task-board-team](packages/dsh-task-board-team/README.zh.md) 将本地 `dsh-agents` 成员绑定至云端 `team-hub`，按租约领取指派 Issue 为本地镜像卡执行，支持决策问题上报、双向评论（`team_comment`）与审阅打回返工；[dsh-task-board-remote](packages/dsh-task-board-remote/README.zh.md) 将看板能力面（`board.v1`）挂载至远程桥扩展缝，让已配对手机直接读写同一份宿主权威账本；[dsh-client-ui-task-board-ssh](packages/dsh-task-board-ssh/README.zh.md) 经 `dsh-ssh` 将任务卡在远端主机以脱离式无头 `direct`（支持 `dsh` / Claude Code / Codex / 自定义命令，本机离线继续运行）或本地 `proxy` 模式执行，支持 `in-place` 目录与按次 `git` 工作树同步。
- **会话持久化复用与冻结交接包（Freeze Handover）**：周期性任务可开启会话复用，保留完整上下文记忆；支持通过 `<<<FREEZE` 协议将会话上下文一键冻结为包含“目标/进度/下一步”的结构化快照，并绑定工作区、预设与权限三元组，接手 Agent 瞬间无缝继承前序成果，同时内置提示词注入防御与来源审计。
- **企业级权限基线、安全确认门与消费熔断保护**：任务可细粒度钉住工作区、Agent 预设、沙箱权限、执行模型与推理思考强度，钉子校验失败即 Fail-Closed；超出安全基线的高权限操作设有「人工确认门（Permission Gate）」，未在 Web 界面显式放行前坚决拒绝执行与调度，杜绝 Agent 越权危害宿主系统；支持配置看板级每日 Token 消费预算上限（`spendBudgetTokens`），防止后台死循环产生意外费用。
- **面向智能体的双向工具面与外部成果统一**：向大模型完整暴露 8 个原生工具（`task_board_list`、`task_board_get`、`task_board_create`、`task_board_update`、`task_board_set_parent`、`task_board_run`、`task_board_manage`、`task_board_schedule`），赋予对话中的 Agent 自身查看看板、分解子任务、编排流水线与自动化调度的全套能力；同时支持通过 `record-external-outcome` 统一登记在 Claude Code、Codex 等外部工具中完成的工作，让异构开发流统一汇总至一张看板。

| 多列看板与智能体协作 | 后台定时调度与参数配置 |
| --- | --- |
| ![DeepSeek Harness 任务看板界面 — AI 智能体多列任务状态流转与并发执行](docs/screenshots/09-task-board.png) | ![DeepSeek 任务详情与后台定时执行设置 — 智能体参数配置、Cron 调度与执行历史](docs/screenshots/10-task-board-detail-cron.png) |

### 梁神模式（LiangShen Mode · 极简 Persona、PTC 运行时与高效调度引擎）

在新建会话输入框左侧通过专属老虎机拨杆切换，或在“设置 > Agent 预设”中选用。梁神模式（`dsh-liangshen`）是专为追求**极致推理效率、超低静态上下文开销与严苛工程执行纪律**而深度重构的杀手级预设与运行时插件。针对主流大模型在长程编程任务中容易出现的系统提示词冗长膨胀、工具 Schema 挤占上下文、思维链无效空转（如“流水账推理”）以及多轮遗忘退化等痛点，梁神模式通过原生极简提示词、程序化代码工具调用（PTC）、按需工具族温和分页与关键事实局部就近投射，提供纯粹而强悍的编程作战体验：

- **极简 Persona 与严苛行动导向纪律（Zero Prompt Waste）**：彻底剥离官方 Standard 预设中冗长繁琐的系统级条文，将提示词极致收敛为单行 Persona 与经过实战千锤百炼的高效工程纪律。内置反思熔断（同一假设推演不超过两轮，缺少事实立即闭合思考并调用原生工具探测，杜绝凭空揣测）、行动导向（思考过程仅用于决定下一步具体操作，严禁在思考中预演完整代码）、并发探索（单轮内并发派发多个独立检测或搜索工具）、YAGNI 与 PDCA 循环（单步验证单一假设，不写冗余注水注释）、以及有界收敛纪律（前置检查最多 2-3 轮即刻收敛，迅速转入实际作答或编辑）。大幅降低静态 Token 占用，让模型注意力百分之百倾注于业务与代码本身。
- **程序化工具调用传输（PTC · Programmatic Tool Calling）**：彻底终结在每次请求中平铺上百个 JSON Schema 工具参数的低效模式。默认将网络线协议（wire）极致收拢为唯一的 `run_code`（运行 TypeScript 脚本），其余所有工具均通过自动生成的强类型 SDK 在独立的沙箱线程中以代码形式调用。无论系统注册了多少复杂工具，静态传输面始终保持极小体积；模型可原生利用 `Promise.all` 编写并发工具调用，并在程序内预先过滤、聚合、提取关键数据，只将精炼结论回传至对话上下文，从根本上解决大文本输出打爆 Token 的问题。对于习惯原生工具面的场景，亦可在插件设置中一键无缝切换为组装好的原生工具清单（Native）。
- **按需工具族温和分页与零前缀失效延迟回收（Gentle Tool Paging）**：针对海量 MCP 工具与高扇出插件工具族，出厂默认启用按需温和分页（默认匹配 `['mcp__*', 'browser_*', 'task_board_*', 'team_*', 'squad*', 'ui_*', 'ssh_*']`，宿主内建工具全部常驻，亦可在插件设置的「按需工具族」中自定义；亦支持通过 `keepSections` 显式保留指定的官方系统提示词段）。与 DSH 0.2.3-alpha.2+ 官方 MCP `toolLoading: 'on-demand'` 和平共处：保留官方 `mcp:<server>:tools` 摘要段，且不二次分页 `mcp__<server>__load_tools` 及已按需加载的工具。命中的工具族在初始状态下仅以命名空间摘要形式登记在目录消息中，既不占 wire 协议也不进 SDK 声明；当大模型判定需要使用对应工具族时，可自主调用 `tool_activate({ namespace })` 按需挂载。内置 LRU 策略（上限 3 个活跃命名空间），激活或调用均刷新新近度；可选 `idleReclaimSteps`（默认 `0` 关闭）仅在下次激活触碰或压缩/结束边界延迟回收长期闲置命名空间，避免在对话中途改写工具表而打穿提示词前缀缓存，激活状态在会话压缩与恢复后完整重建。
- **关键事实登记簿与就近状态投射（Fact Register & Working Context）**：长程多轮对话中大模型极易遗忘早期的关键业务约束或踩过的坑。插件向模型提供专属 `fact_register` 工具，可将用户硬性约束、已确认的架构决策或失败路径登记为单行事实（每条不超过 160 字符，最多保留 12 条）。关键事实随 `[Working Context: ...]` 状态行在每一轮交互中就近投射至最新消息尾部的局部注意力窗口内，从物理机制上彻底解决长上下文“中间遗忘”与重复踩坑顽疾。
- **原生调度者架构与敏捷访谈纪律（Dispatcher Identity & Triage）**：预设出厂深度集成调度者（Dispatcher）架构规范，赋能模型以团队指挥官身份统领工程任务。内置复杂度分诊机制（L0/L1 单点任务直接敏捷执行，L2 复杂任务严格遵循“澄清访谈 -> 架构规划 -> 并发子代理派发 -> 双层严格验收”标准流）；设定严格的提问预算控制（单轮最多 4 问、总计最多 3 轮、影响面排序、假设先行），杜绝无效拉扯；任务状态权威沉淀于 `todo_write`，杜绝浮躁的敷衍式交付。
- **新建会话老虎机拨杆与炫酷中奖特效（Composer Slot Lever）**：在新建会话输入框工具行、模型选择器左侧，精心打造了一台复古老虎机拨杆控件。下拉拨杆（支持鼠标拖拽、单击或键盘快捷操作）即可一键为当前新建会话装配梁神模式，拉下命中即触发绚丽的中奖粒子特效（闪光、冲击环、火花粒子与专属彩蛋横幅）；上推即可平滑切回默认模式。拨杆自适应全局主题色彩，且在会话开始后自动隐藏，丝滑灵动，极具极客趣味。

详细机制、评测数据与高级配置参数见 [dsh-liangshen README](packages/dsh-liangshen/README.zh.md)。

### 智能体小队（Agent Squads · 可复用成员定义与整队协同运行）

通过侧边栏“智能体”入口进入。智能体小队（`dsh-agents`）把跨会话复用的专业 AI 角色与团队编制沉淀为宿主权威账本：每个小队管理一组有序成员，既可按需单独点播某个成员开启专属会话，也可一键发起整队 Agent Teams 协同攻坚：

- **可复用小队与成员定义（Reusable Squad & Member Definitions）**：小队支持配置名称、职责描述、可选绑定工作区与整队运行的 Lead 预设；每位成员独立钉住显示名称、Agent 预设（如梁神模式或研究小队预设）、沙箱权限、模型路由、推理思考强度与成员简报（Brief），或改为绑定一个外部 CLI Harness 配置（与预设、权限、模型、思考档位互斥）。DSH 成员的简报仅通过系统提示词段注入该成员专属会话，绝不污染首条用户消息或普通对话会话；Harness 成员的简报则作为外部 CLI 任务文本的开头。
- **整队 Agent Teams 协同运行与实时投影（Whole-Squad Runs & Live Projection）**：一键启动整队运行，小队名册与任务目标经 `team:squad` 系统提示词上下文直达 `<小队名> / Lead` 会话；Lead 按成员钉住的预设、权限与模型动态孵化专属 Teammate，任一钉子无法兑现立即 Fail-Closed 报错而不静默降级。前端直接读取共享会话存储中的 `agentTeam` 投影（`stateVersion` 4），实时呈现 Lead 与各 Teammate 的角色、执行阶段与启动异常，全程无需轮询。
- **10 项全会话定义管理与启动工具（10 Model-Facing Management & Launch Tools）**：向宿主全体会话注册 `squads_list`、`squads_read`、`squads_create`、`squads_update`、`squads_delete`、`squad_member_add`、`squad_member_update`、`squad_member_remove`、`squads_run_member`、`squads_run_squad` 共 10 项进程内工具，支持对话中的 Agent 自主编排小队、点播单成员会话或发起整队运行，删除操作强制要求 `confirm: true` 安全确认。
- **原子账本持久化与同源运行时避让（Atomic Ledger & Runtime Coexistence）**：定义与最新 200 条运行记录经临时文件 fsync + 原子 rename 持久化于 `$DSH_HOME/dsh-agents/ledger.json`（由 `ledger.json.lock` 保证单进程独占，损坏账本原样保留绝不覆盖）；当宿主已挂载官方 `agentTeams` 服务时自动避让内置团队运行时并无缝复用官方状态投影。
- **外部 CLI Harness 子插件与委派（CLI Harness Sub-Plugins & Delegation）**：`dsh-agents` 提供 `agentsHarness` 服务与 `$DSH_HOME/dsh-agents/harnesses.json` 配置账本，四个 host-only 子插件分别注册 Claude Code（`claude-code`）、Codex（`codex`）、Kimi Code（`kimi-code`）与 Antigravity（`antigravity`）适配器：`dsh-agents-claude-code`、`dsh-agents-codex`、`dsh-agents-kimi-code`、`dsh-agents-antigravity`。每个启用的 Harness 配置注册外部子代理提供方（`agents-harness:<id>`）与模型工具 `subagent_<id>`，并运行持久流式会话：Kimi Code 与 Antigravity 走 ACP，Claude Code 走原生 stream-json，Codex 走原生 app-server；实时进度显示在 DSH 对话工具卡片、会话面板活动与小队面板运行记录中，支持追加消息、取消与自动/手动权限审批。它也可直接绑定为小队成员运行而不创建 DSH 会话；`ssh` 传输经 `dsh-ssh` 在远端主机执行同一 CLI。

详细契约、工具表与安全模型见 [dsh-agents README](packages/dsh-agents/README.zh.md)。

### 实时浏览器视图（Browser View · 右侧栏 CDP 实时投屏与网页自动化）

在会话右侧栏标签条或引导胶囊中打开。实时浏览器视图（`dsh-browser-view`）为 Agent 提供一个由宿主驱动、用户可在聊天旁侧实时观看的受控 Chromium 浏览器标签页，实现前端开发验证、视觉巡检与网页交互的全程可视化闭环：

- **右侧栏 CDP 实时投屏与保活挂载（Right-Docked Screencast & Keep-Mounted View）**：注册专属右侧栏标签页类型 `browser-view`（与官方 `browser` 标签页和平共处），通过单条 WebSocket 实时绘制 CDP `Page.startScreencast` 画面帧、当前 URL、标题与 Agent 最近一次操作摘要；切换标签 chip 时保持挂载不断连，仅在页面变化时推流。
- **默认隔离 Chromium 与真实已登录浏览器接管（Isolated Chromium & Real Browser Attach）**：默认惰性拉起带有一次性临时配置目录与随机调试端口的无头 Chromium（固定 1280x800 视口，访问本机 DSH Web GUI 遇 401 鉴权时自动内存取票完成登录）；开启 `realBrowserEnabled` 后可通过本地回环 CDP 端点（默认 `http://127.0.0.1:9222`）直接接管用户以非默认数据目录启动的 Chrome 或 Edge，直接在既有登录态下操作全部标签页，绝不导出或复制任何 Cookie。
- **11 项受控浏览器交互工具（11 Agent Browser Tools）**：提供 `browser_navigate`、`browser_click`、`browser_type`、`browser_press`、`browser_scroll`、`browser_snapshot`、`browser_screenshot`、`browser_console`、`browser_network`、`browser_tabs`、`browser_close` 完整工具链；`browser_snapshot` 输出深度优先编号（`ref`）与坐标框的 DOM 结构树供精准点击与输入，每个标签页独立维护控制台日志与网络请求环形缓冲区。
- **高保真无损区域截图与证据入列（Lossless Region Screenshots & Transcript Evidence）**：`browser_screenshot` 默认输出无损 PNG 并经宿主附件服务直接写入对话轨迹；支持传入与 `browser_snapshot` 同坐标系的 `clip: { x, y, width, height }` 进行局部区域裁剪（默认 2x 渲染倍率，可选 1x/2x/3x），显著提升模型视觉 Token 细节分辨率，越界裁剪或连接失败均显式报错而不静默回退。

详细配置、真实浏览器启动参数与安全边界见 [dsh-browser-view README](packages/dsh-browser-view/README.zh.md)。

### 手机 App 远程访问（Mobile Remote · 原生手机 App 接入）

在 profile 中安装 [`@linxin666/dsh-remote-bridge`](packages/dsh-remote-bridge/README.zh.md) 插件并重启服务后，既可在官方「设置 → 远程连接」页面的专属配对卡（`settings.remoteConnection.extensions`）中操作，也可点击侧边栏底部的二维码图标（aria-label 为「配对 iPhone」）打开配对面板，使用手机 App 扫码即可直接开始使用。（网页端远程配对与审批由 DSH 官方 Remote Connection 承担。）

配对面板具备本地安全保护，令牌路由（`/remote-bridge/pair/token`）带有回环门控，仅允许在本机浏览器中访问（非本机访问返回 403）。面板生成的配对码为一次性凭据，有效期为 30 秒，点击「重新取码」将作废上一张配对码。二维码编码包含服务地址与令牌的文档（URL 形如 `wss://<origin>/ios/v1?token=...`），手机 App 扫码后即可同时获取服务地址与鉴权令牌。

网络接入协议面仅暴露 `/ios/v1` 一个 WebSocket 端点，隧道与局域网转发均指向仅放行该路径的入站闸门，公网无法直接访问 Web GUI 路由。服务地址按实时状态（中继租约或运行中的隧道）、环境变量 `DSH_REMOTE_PUBLIC_BASE_URL` 以及局域网转发器实际监听地址的顺序解析。默认配置下公网可用（中继默认开启、隧道默认关闭、局域网转发默认关闭）；若需在局域网内直连，需在插件配置中开启局域网转发。

[iOS App 还在内测，欢迎来 Discord 交流](https://discord.gg/JdKTTdpUH)。

### 远程连接（SSH Ops · 多设备项目聚合、Web 终端、SFTP 与集群运维）

通过侧边栏“SSH”入口打开远程运维面板（详见 [dsh-ssh README](packages/dsh-ssh/README.zh.md)）。支持私钥文件、受管密钥引用与密码认证，可一键导入本地 `~/.ssh/config` 主机列表；配置数据安全保存在 `~/.dsh/dsh-ssh.json` 中，并向同宿主扩展（如 `dsh-task-board-ssh`）暴露 `dshSsh` 服务。面板提供以下操作能力：

- **多设备远程项目聚合与会话回传**：在左侧栏与新建会话 Hero 注入设备选择下拉入口，将多台 SSH 设备的 DSH 项目与会话聚合显示到本机左侧栏；支持远端投影 + gzip 压缩、尾部窗口分页、`afterSeq` 增量同步、本地 LRU 缓存、单飞去重与按主机退避熔断，并可经 WebSocket 实时流式续聊或新建远端会话；
- **Web 终端**：基于 xterm.js 的完整远程交互终端，支持实时输出与窗口自适应；
- **文件传输**：集成 SFTP 上传与下载功能，提供进度提示并支持可视化浏览远程目录；
- **端口转发**：支持建立本地到远程内部服务的加密隧道（如内网数据库、后端 API），默认仅监听 127.0.0.1 安全地址；
- **集群并发执行**：支持多主机批量命令执行，并可通过别名、运行环境或标签进行过滤；
- **Agent 直连调用**：智能体与面板共享主机配置，在会话中发出指令即可委派 Agent 执行远程巡检与运维命令。

### 使用统计（Usage Statistics · Token 消耗追踪、余额预警与 Token 银行）

在“设置 > 使用统计”中集中查看 token 消耗数据、供应商余额以及编程套餐额度，支持自动定时刷新与手动即时查询。

- **用量明细**：查看每日输入、输出与缓存用量，按不同供应商与模型细分展示，并提供最近 30 天消费趋势；支持的供应商提供账户余额查询，针对 DeepSeek 官方路由还提供峰谷分时计费与账单估算。
- **个人套餐追踪**：实时展示 Kimi、GLM、MiniMax、OpenCode Go、Codex / ChatGPT 等平台编程套餐的使用比例与重置周期。
- **Token 银行**：所有 provider 每消耗 100 万 tokens 铸造 1 鲸元，以“鲸元券”形式展示台账周期内的累计 token 与调用指标，支持保存票券卡片与系统级分享。
- **桌面宠物联动**：安装宠物插件后，可通过桌面悬浮挂件的气泡提示直接查看当前会话供应商的额度、余额或今日消耗。

统计自插件首次启用起计，不回填历史数据；鲸元券统计台账窗口内所有 provider 的 tokens（消费行仍只来自 DeepSeek 官方余额观测）。支持的供应商列表与配置细节见 [dsh-usage README](packages/dsh-usage/README.zh.md)。

![DeepSeek Token 用量统计与 Token 银行 — API 消耗追踪与账单估算](docs/screenshots/35-usage-token-bank.webp)

### 会话归档管理（Session Archive Manager · 全文检索与生命周期策略）

会话归档管理（`dsh-session-archive`）是专为解决大量长短期会话堆积而设计的集中管理模块，随全家桶安装生效：

- **集中检索与状态筛选**：统一呈现活跃会话、已归档会话、空白会话、子代理派生会话以及无工作区会话，支持按标题、工作区、状态及会话 ID 进行关键词搜索与多维排序；
- **安全批量操作**：支持跨筛选结果的多选批量归档、批量恢复以及级联物理删除。执行物理删除时系统将明确提示受影响的后代会话数与预计释放空间，大批量删除需二次确认；当前处于运行中或带有运行中子代理的会话受到严格保护，防止误删；
- **自动化生命周期策略**：提供两个默认关闭的自动化策略：根据最后活跃时间自动归档、根据归档时间自动清理超期数据，支持在启用前进行结果预览与单次手动执行。

删除操作不可逆，所有管理路由严格限制本机回环访问。详细机制见 [dsh-session-archive README](packages/dsh-session-archive/README.zh.md)。

### 更多插件（More Plugins）

- **图示渲染**（[`@linxin666/dsh-client-ui-diagrams`](packages/dsh-diagrams/README.zh.md)）：聊天区优先经官方 `conversation.chat.markdown.fence` 槽位将 `mermaid` 代码块原地渲染为 SVG 图示（文档预览等无该槽位的视图回落至作用域 DOM 观察），跟随界面明暗主题重绘并经双重安全消毒。
- **Windows 常驻 Bash**（[`@linxin666/dsh-win-bash`](packages/dsh-win-bash/README.zh.md)）：为 Windows x64 会话提供经 SHA256 与强制完整性标签校验的随包 MinGit 常驻 `win_bash` 进程，保留跨调用目录与环境变量状态并自动剥离终端转义序列。
- **任务看板 GitHub 同步**（[`@linxin666/dsh-client-ui-task-board-github`](packages/dsh-task-board-github/README.zh.md)）：为任务看板无缝接入 GitHub Issues 与 PR 状态双向同步，自动化驱动 AI Agent 修复缺陷与提 PR。
- **任务看板团队协作**（[`@linxin666/dsh-client-ui-task-board-team`](packages/dsh-task-board-team/README.zh.md)）：将本地 `dsh-agents` 成员绑定至云端 `team-hub`，按租约认领指派 Issue 为镜像卡执行，支持问题路由、`team_comment` 评论与审阅返工。
- **任务看板远端面**（[`@linxin666/dsh-task-board-remote`](packages/dsh-task-board-remote/README.zh.md)）：将任务看板能力面（`board.v1`）挂载至 `dsh-remote-bridge` 扩展缝，使已配对手机直接读写同一份宿主账本。
- **任务看板 SSH 远端执行**（[`@linxin666/dsh-client-ui-task-board-ssh`](packages/dsh-task-board-ssh/README.zh.md)）：经 `dsh-ssh` 把任务卡在远端主机以无头 `direct`（支持 `dsh` / Claude Code / Codex / 自定义命令）或本地 `proxy` 模式运行，支持 `in-place` 目录与按次 `git` 工作树同步。
- **Skill 中心**（[`@linxin666/dsh-client-ui-skill-explorer`](packages/dsh-skill-explorer/README.zh.md)）：按来源集中查看与管理已加载的 agent skills，支持按名称与功能描述实时搜索过滤，多工作区独立呈现，支持一键启停、新建与删除。
- **插件增强（更新与开关）**（[`@linxin666/dsh-client-ui-plugin-manager`](packages/dsh-plugin-manager/README.zh.md)）：为官方插件页补充注册表批量更新检测、按精确版本忽略与恢复、DSH 运行时最低版本门控与一键升级（原生 `[data-plugin-versions]` 存在时单包区自动退让），支持内置插件按标题/包名/行 ID 关键词检索与分页浏览（每页 20 项），并提供可视化启停开关与配置编辑。
- **创意工坊与综合设置面板**：含 [**创意工坊客户端**](packages/dsh-market/README.zh.md)（`@linxin666/dsh-client-ui-market`，在线浏览与一键安装皮肤、宠物、插件与预设）与 [**综合设置面板**](packages/dsh-web-settings/README.zh.md)（`@linxin666/dsh-client-ui-web-ui-settings`，集中承载家族插件开关与配置表单）。
- **会话 ID 辅助**（[`@linxin666/dsh-client-ui-session-id`](packages/dsh-session-id/README.zh.md)）：在会话环境信息面板提供当前会话 ID 一键复制行（`conversation.session.panel.environment.row`），并在侧边栏底部提供全部会话完整 ID 的快速检索与复制。
- **俄语语言包**（[`@linxin666/dsh-i18n`](packages/dsh-i18n/README.zh.md)）：集中承载全家族插件命名空间的俄语（`ru`）多语言字典支持。

### 皮肤

经典的 Blue Fantasy 蓝色幻想是随皮肤插件内置的默认主题：深邃的靛蓝色调贯穿全局，搭配半透明毛玻璃面板与定制鲸鱼插画，在暗色模式下具有优秀的视觉沉浸感。其他精美皮肤与 Wallpaper Engine 动态壁纸由皮肤插件统一管理，可直接在[创意工坊](https://dsh-market.com)在线预览、试穿与一键安装。

![DeepSeek Harness 主题皮肤 — Blue Fantasy 暗黑沉浸风格预览](docs/screenshots/17-skin-blue-fantasy-dark.png)

## 快速上手

### 系统要求

- 已安装 DeepSeek Harness 且 `dsh web` 可正常启动。
- npm 安装方式无需额外环境；若从源码仓库构建，需要 Node.js >= 24.22.3 / >= 26.13.1 与 pnpm 环境。

### 三步上手（npm 安装，推荐）

- **DSH Web CLI（现有浏览器服务）**：
  1. 先完成三项构建脚本审批（见“安装排障”），再安装聚合包：`dsh plugin --profile web add @linxin666/dsh-web-all@latest`
  2. 重启 `dsh web` 服务，侧边栏将自动呈现各插件入口
  3. 打开“设置 > 插件配置”按需开关插件，或在皮肤面板选用主题
- **官方桌面客户端（DeepSeek Harness Desktop）**：
  1. 打开官方桌面客户端，进入“设置 → 插件”页面
  2. 在插件安装框中输入 `@linxin666/dsh-web-all` 并确认安装
  3. 重启客户端，即可在侧边栏与“设置”中使用各插件功能

> 若仅需要皮肤功能，可单独安装 `@linxin666/dsh-client-ui-skin-center`。若因包管理器门禁安装到旧版本，请参阅后文“安装排障”。

### 从 GitHub 仓库直接安装

仓库根目录声明了标准 `dsh.bundle` 装配清单，支持直接通过仓库地址安装，无需手动克隆代码与构建：

```sh
dsh plugin --profile web add github:zhu1090093659/dsh-web
# 或使用完整 git 地址：dsh plugin --profile web add git+https://github.com/zhu1090093659/dsh-web.git
```

该方式与直接从 npm 安装聚合包效果等价，二者择其一即可。请勿同时通过两种方式安装，以免出现 entry id 冲突。

### 从仓库安装（开发调试）

如需二次开发或调试插件，可按以下步骤从源码构建（要求 Node.js >= 24.22.3 / >= 26.13.1 与 pnpm）：

```sh
# 1. 克隆源码仓库
git clone https://github.com/zhu1090093659/dsh-web.git
cd dsh-web

# 2. 安装项目依赖（自动对齐宿主 @deepseek-ai SDK 软链）并构建全包
pnpm run deps:install
pnpm build

# 3. 将本地包软链挂载至 web profile（建议先链接所有子包再注册聚合包）
node scripts/link-profile.mjs
dsh plugin --profile web add link:$(pwd)/packages/dsh-web-all

# 4. 重新启动 dsh web 服务
dsh web
```

> 提示：profile 目录未配置为 pnpm workspace，聚合包内部的 `workspace:*` 依赖在解析时会尝试回退拉取 npm 线上版本。若线上包存在版本差异，请先运行 `node scripts/link-profile.mjs` 确保全部子包均指向本地构建产物。

### 单独安装某个插件

如果不需要安装全家桶，可根据实际需求单独安装各个功能模块：

```sh
dsh plugin --profile web add @linxin666/dsh-client-ui-task-board@latest            # 任务看板
dsh plugin --profile web add @linxin666/dsh-liangshen@latest                       # 梁神模式（极简预设与 PTC 传输）
dsh plugin --profile web add @linxin666/dsh-agents@latest                          # 智能体小队（可复用成员与整队运行）
dsh plugin --profile web add @linxin666/dsh-agents-claude-code@latest               # Claude Code CLI Harness 适配器
dsh plugin --profile web add @linxin666/dsh-agents-codex@latest                     # Codex CLI Harness 适配器
dsh plugin --profile web add @linxin666/dsh-agents-kimi-code@latest                 # Kimi Code CLI Harness 适配器
dsh plugin --profile web add @linxin666/dsh-agents-antigravity@latest               # Antigravity CLI Harness 适配器
dsh plugin --profile web add @linxin666/dsh-client-ui-browser-view@latest          # 实时浏览器视图（右侧栏 CDP 投屏与控制）
dsh plugin --profile web add @linxin666/dsh-remote-bridge@latest                   # 手机 App 远程访问（协议 v1 桥接）
dsh plugin --profile web add @linxin666/dsh-client-ui-task-board-github@latest     # 任务看板 GitHub Issues 同步扩展
dsh plugin --profile web add @linxin666/dsh-client-ui-task-board-team@latest       # 任务看板云端团队协作扩展
dsh plugin --profile web add @linxin666/dsh-task-board-remote@latest               # 任务看板手机远端面扩展
dsh plugin --profile web add @linxin666/dsh-client-ui-task-board-ssh@latest        # 任务看板 SSH 远端执行扩展
dsh plugin --profile web add @linxin666/dsh-ssh@latest                             # 远程连接（SSH 终端与集群运维）
dsh plugin --profile web add @linxin666/dsh-usage@latest                           # 使用统计与 Token 银行
dsh plugin --profile web add @linxin666/dsh-session-archive@latest                 # 会话归档管理
dsh plugin --profile web add @linxin666/dsh-client-ui-diagrams@latest              # Mermaid 图示原地渲染
dsh plugin --profile web add @linxin666/dsh-win-bash@latest                        # Windows 常驻私有 Bash
dsh plugin --profile web add @linxin666/dsh-client-ui-skin-center@latest           # 皮肤中心
dsh plugin --profile web add @linxin666/dsh-pet@latest                             # 桌面悬浮宠物
dsh plugin --profile web add @linxin666/dsh-client-ui-market@latest                # 创意工坊客户端
dsh plugin --profile web add @linxin666/dsh-client-ui-preset-center@latest         # 预设中心
dsh plugin --profile web add @linxin666/dsh-client-ui-plugin-manager@latest        # 插件增强（更新与开关）
dsh plugin --profile web add @linxin666/dsh-client-ui-skill-explorer@latest        # Skill 中心
dsh plugin --profile web add @linxin666/dsh-client-ui-web-ui-settings@latest       # 综合设置面板
dsh plugin --profile web add @linxin666/dsh-client-ui-session-id@latest            # 会话 ID 复制
dsh plugin --profile web add @linxin666/dsh-i18n@latest                            # 俄语语言包
```

<details>
<summary><strong>全部 npm 包一览</strong></summary>

所有插件均以 `@linxin666/dsh-*` 命名空间公开发布于 npm（涵盖本仓 `packages/` 下 25 个家族包与 4 个独立卫星仓包，共 29 个包）：

| npm 包名 | 文档入口 | 功能说明 |
| --- | --- | --- |
| [@linxin666/dsh-web-all](https://www.npmjs.com/package/@linxin666/dsh-web-all) | [README](packages/dsh-web-all/README.zh.md) | 全家桶聚合包：一站式包含全部功能插件、皮肤中心、桌面宠物与预设中心 |
| [@linxin666/dsh-client-ui-task-board](https://www.npmjs.com/package/@linxin666/dsh-client-ui-task-board) | [README](packages/dsh-task-board/README.zh.md) | 任务看板：Host 权威 Schema v7 五列账本、树状子任务父卡自治派发、多模态卡片附件与 Cron/单次定时调度 |
| [@linxin666/dsh-client-ui-task-board-github](https://www.npmjs.com/package/@linxin666/dsh-client-ui-task-board-github) | [README](packages/dsh-task-board-github/README.zh.md) | 任务看板扩展：GitHub Issues 与 PR 状态双向同步及自动化提 PR 闭环 |
| [@linxin666/dsh-client-ui-task-board-team](https://www.npmjs.com/package/@linxin666/dsh-client-ui-task-board-team) | [README](packages/dsh-task-board-team/README.zh.md) | 任务看板扩展：绑定本地 `dsh-agents` 成员认领云端 `team-hub` Issue、问题路由、双向评论与返工 |
| [@linxin666/dsh-task-board-remote](https://www.npmjs.com/package/@linxin666/dsh-task-board-remote) | [README](packages/dsh-task-board-remote/README.zh.md) | 任务看板远端面：将看板能力面（`board.v1`）挂载至 `dsh-remote-bridge` 供已配对手机读写同一账本 |
| [@linxin666/dsh-client-ui-task-board-ssh](https://www.npmjs.com/package/@linxin666/dsh-client-ui-task-board-ssh) | [README](packages/dsh-task-board-ssh/README.zh.md) | 任务看板扩展：经 `dsh-ssh` 在远端主机以无头 `direct` 或本地 `proxy` 模式运行卡片（支持 `in-place` 与按次 `git` 工作树） |
| [@linxin666/dsh-liangshen](https://www.npmjs.com/package/@linxin666/dsh-liangshen) | [README](packages/dsh-liangshen/README.zh.md) | 梁神模式：极简系统提示词、PTC 程序化工具传输、按需工具族温和分页、事实登记簿、调度者纪律与老虎机拨杆 |
| [@linxin666/dsh-agents](https://www.npmjs.com/package/@linxin666/dsh-agents) | [README](packages/dsh-agents/README.zh.md) | 智能体小队：可复用小队与成员定义、整队 Agent Teams 运行与实时投影、10 项模型原生工具、外部 CLI Harness 配置与委派 |
| [@linxin666/dsh-agents-claude-code](https://www.npmjs.com/package/@linxin666/dsh-agents-claude-code) | [README](packages/dsh-agents-claude-code/README.zh.md) | CLI Harness 适配器：向 `dsh-agents` 的 `agentsHarness` 服务注册 Claude Code 适配器 |
| [@linxin666/dsh-agents-codex](https://www.npmjs.com/package/@linxin666/dsh-agents-codex) | [README](packages/dsh-agents-codex/README.zh.md) | CLI Harness 适配器：向 `dsh-agents` 的 `agentsHarness` 服务注册 Codex 适配器 |
| [@linxin666/dsh-agents-kimi-code](https://www.npmjs.com/package/@linxin666/dsh-agents-kimi-code) | [README](packages/dsh-agents-kimi-code/README.zh.md) | CLI Harness 适配器：向 `dsh-agents` 的 `agentsHarness` 服务注册 Kimi Code 适配器 |
| [@linxin666/dsh-agents-antigravity](https://www.npmjs.com/package/@linxin666/dsh-agents-antigravity) | [README](packages/dsh-agents-antigravity/README.zh.md) | CLI Harness 适配器：向 `dsh-agents` 的 `agentsHarness` 服务注册 Antigravity 适配器 |
| [@linxin666/dsh-client-ui-browser-view](https://www.npmjs.com/package/@linxin666/dsh-client-ui-browser-view) | [README](packages/dsh-browser-view/README.zh.md) | 实时浏览器视图：右侧栏 CDP 实时投屏、隔离 Chromium 与真实已登录浏览器接管、11 项交互与无损区域截图工具 |
| [@linxin666/dsh-remote-bridge](https://www.npmjs.com/package/@linxin666/dsh-remote-bridge) | [README](packages/dsh-remote-bridge/README.zh.md) | 手机 App 远程访问：协议 v1 宿主适配、原生客户端 WebSocket、入站网关与公网中继/隧道/局域网接入 |
| [@linxin666/dsh-ssh](https://www.npmjs.com/package/@linxin666/dsh-ssh) | [README](packages/dsh-ssh/README.zh.md) | 远程运维面板：Web 终端、SFTP 传输、端口转发隧道、集群批量执行与 6 项 `ssh_*` 智能体工具 |
| [@linxin666/dsh-usage](https://www.npmjs.com/package/@linxin666/dsh-usage) | [README](packages/dsh-usage/README.zh.md) | 用量统计：Token 消耗明细、供应商余额预警、编程套餐追踪与 Token 银行鲸元券 |
| [@linxin666/dsh-session-archive](https://www.npmjs.com/package/@linxin666/dsh-session-archive) | [README](packages/dsh-session-archive/README.zh.md) | 会话归档管理：全量会话多维检索、批量归档恢复、级联物理清理与自动化生命周期策略 |
| [@linxin666/dsh-client-ui-diagrams](https://www.npmjs.com/package/@linxin666/dsh-client-ui-diagrams) | [README](packages/dsh-diagrams/README.zh.md) | 图示渲染：把会话正文与文档预览面板中的 `mermaid` 代码块按需原地渲染为 SVG 图示 |
| [@linxin666/dsh-win-bash](https://www.npmjs.com/package/@linxin666/dsh-win-bash) | [README](packages/dsh-win-bash/README.zh.md) | Windows 常驻私有 Bash：面向 Windows x64 会话的 SHA256 校验随包 MinGit 常驻 `win_bash` 进程 |
| [@linxin666/dsh-client-ui-market](https://www.npmjs.com/package/@linxin666/dsh-client-ui-market) | [README](packages/dsh-market/README.zh.md) | 创意工坊客户端：在线浏览与一键下载安装主题皮肤、桌面宠物、插件与社区预设 |
| [@linxin666/dsh-client-ui-plugin-manager](https://www.npmjs.com/package/@linxin666/dsh-client-ui-plugin-manager) | [README](packages/dsh-plugin-manager/README.zh.md) | 插件增强（更新与开关）：官方插件页注册表版本检测、运行时版本门控升级与可视化状态配置 |
| [@linxin666/dsh-client-ui-skill-explorer](https://www.npmjs.com/package/@linxin666/dsh-client-ui-skill-explorer) | [README](packages/dsh-skill-explorer/README.zh.md) | Skill 中心：按来源集中浏览、检索、启停、新建与管理已加载的 agent skills |
| [@linxin666/dsh-client-ui-web-ui-settings](https://www.npmjs.com/package/@linxin666/dsh-client-ui-web-ui-settings) | [README](packages/dsh-web-settings/README.zh.md) | 综合设置面板：集中承载 dsh-web 家族插件启用开关与配置表单的一级设置分区 |
| [@linxin666/dsh-client-ui-session-id](https://www.npmjs.com/package/@linxin666/dsh-client-ui-session-id) | [README](packages/dsh-session-id/README.zh.md) | 会话 ID 辅助：侧边栏底部快速查看、搜索与一键复制会话完整 ID |
| [@linxin666/dsh-i18n](https://www.npmjs.com/package/@linxin666/dsh-i18n) | [README](packages/dsh-i18n/README.zh.md) | 俄语语言包：集中承载家族全部插件命名空间的俄语（`ru`）多语言字典 |
| [@linxin666/dsh-client-ui-skin-center](https://www.npmjs.com/package/@linxin666/dsh-client-ui-skin-center) | [dsh-skins](https://github.com/zhu1090093659/dsh-skins) | 皮肤中心（卫星仓）：主题皮肤与 Wallpaper Engine 动态壁纸的加载引擎，内置 Blue Fantasy 主题 |
| [@linxin666/dsh-pet](https://www.npmjs.com/package/@linxin666/dsh-pet) | [dsh-pet](https://github.com/zhu1090093659/dsh-pet) | 桌面宠物（卫星仓）：注册表驱动的桌面交互悬浮挂件与用量气泡提示 |
| [@linxin666/dsh-client-ui-preset-center](https://www.npmjs.com/package/@linxin666/dsh-client-ui-preset-center) | [dsh-presets](https://github.com/zhu1090093659/dsh-presets) | 预设中心（卫星仓）：创意工坊社区 Agent 预设本地库管理与按需启用 |
| [@linxin666/dsh-client-ui-community-plugins](https://www.npmjs.com/package/@linxin666/dsh-client-ui-community-plugins) | [dsh-community-plugins](https://github.com/zhu1090093659/dsh-community-plugins) | 社区插件索引（卫星仓）：驱动创意工坊与设置页的社区插件权威清单数据源 |

</details>

### 验证与卸载

安装后重启 `dsh web` 服务，侧边栏出现对应功能图标即代表加载成功；亦可通过执行 `dsh --profile web --dump-config` 检查配置层挂载状态。若侧边栏未刷新出入口，请确认服务进程已彻底重启。

卸载聚合包：`dsh plugin --profile web remove @linxin666/dsh-web-all`，完成后重启 `dsh web` 即可恢复纯净状态。

技术实现细节与挂载原理解析见 [docs/plugins.md](docs/plugins.md)。

### 安装排障

<details>
<summary><strong>展开查看常见安装与构建排障方案</strong></summary>

<br>

> **pnpm 严格依赖隔离导致模块找不到**：pnpm 的 isolated 模式默认仅将聚合包放置在顶层，部分子包可能被嵌套收敛，导致 `dsh web` 启动时报错 `Cannot find package '@linxin666/dsh-...'`。若遇到此情况，可在 profile 目录的 `pnpm-workspace.yaml` 中添加配置 `nodeLinker: hoisted`（或 `public-hoist-pattern: ['@linxin666/*']`）后重新安装。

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

dsh-web 针对主流操作系统、现代化浏览器及网络拓扑进行了深度工程调优与兼容性保障：

| 维度 | 支持范围与技术规格 |
| --- | --- |
| 宿主运行环境 | DeepSeek Harness CLI (`dsh web`)、官方桌面客户端（DeepSeek Harness Desktop） |
| DSH 版本 | 最低 0.3.0-rc.4（dsh-web-all 组合已完成挂载验证） |
| 操作系统 | macOS (Apple Silicon M 系列 & Intel 芯片)、Windows 10/11 (含 WSL2)、Linux (Ubuntu, Debian, Fedora, Arch, CentOS 等) |
| 浏览器与设备 | 桌面浏览器 (Chrome, Edge, Safari, Firefox)；移动端现代浏览器 (iOS Safari, Android Chrome 等) |
| 网络连接架构 | 本机环回访问 (127.0.0.1)、局域网多设备互联 (LAN)、公网隧道安全穿透 (Cloudflare Tunnel, Tailscale, FRP, Nginx 反向代理) |
| 模型供应商覆盖 | DeepSeek 官方通道与 V4.1 系列模型、Anthropic Claude、Google Gemini、OpenAI、Kimi (Moonshot)、GLM (智谱)、MiniMax、Ollama 本地与云端模型、SiliconFlow 等 |
| 运行时依赖 | npm 方式安装无特殊环境依赖；源码编译需 Node.js >= 24.22.3 / >= 26.13.1 与 pnpm 11 |

## 常见问题

<details>
<summary><strong>安装重启后，侧边栏未显示插件入口怎么办？</strong></summary>

请首先检查插件是否正确安装至 `web` profile（命令需包含 `--profile web`），并通过 `dsh --profile web --dump-config` 验证配置层是否已成功挂载。注意仅刷新网页无法加载新模块，必须彻底重启 `dsh web` 后端服务进程或官方桌面客户端。

</details>

<details>
<summary><strong>关闭浏览器或电脑休眠后，定时任务还会继续执行吗？</strong></summary>

任务调度完全由 `dsh web` 后端宿主进程驱动，无需保持前端浏览器页面打开，关闭浏览器标签页不影响触发与执行。若宿主进程退出、系统关机或整机进入深度睡眠，离线期间错过的触发点会遵循跳过策略处理而不回填补跑；若上一轮仍在运行则会顺延至下一个周期。若希望允许息屏的同时阻止整机空闲休眠，可在任务看板设置中开启跨平台“电源保护”选项。

</details>

<details>
<summary><strong>如何通过手机 App 远程访问 DeepSeek Harness？必须在同一 Wi-Fi 下吗？</strong></summary>

不需要处于同一 Wi-Fi。手机远程访问基于 `dsh-remote-bridge` 的协议 v1 WebSocket 通道（`/ios/v1`）：默认已开启公网中继，点击电脑端侧栏底部的二维码图标（「配对 iPhone」）扫码即可在公网环境下实时流式交互，亦可配置 Cloudflare 隧道或开启插件配置中的局域网转发。隧道或中继波动期间会自动重连，延迟差异主要来自广域网往返时延。

</details>

<details>
<summary><strong>梁神模式如何降低 Token 消耗并加速长程编程任务？</strong></summary>

梁神模式（`dsh-liangshen`）通过极简单行 Persona 削减静态系统提示词，在启用 PTC 时将请求工具面收拢为单一 `run_code` 入口以代码方式并发编排工具，并通过按需工具族温和分页让高扇出工具仅在 `tool_activate` 激活后才进入当前上下文；可选 `idleReclaimSteps` 仅在激活边界或压缩边界延迟回收闲置命名空间，避免频繁改写工具 Schema 造成大模型前缀缓存失效。同时通过 `fact_register` 与 `[Working Context: ...]` 在最新对话窗口就近保留关键事实。

</details>

<details>
<summary><strong>实时浏览器视图能否直接操作我本机已登录的 Chrome / Edge？Cookie 会被复制吗？</strong></summary>

支持。`dsh-browser-view` 默认拉起隔离的无头 Chromium 沙箱，也支持开启 `realBrowserEnabled` 后通过本地回环 CDP（默认 `http://127.0.0.1:9222`）接管用户以非默认数据目录启动的真实 Chrome 或 Edge 实例。所有点击、输入与截图均在原浏览器进程中完成，绝不读取、导出或复制 Cookie 数据库。

</details>

<details>
<summary><strong>智能体小队（Agent Squads）与内置多智能体有什么区别？</strong></summary>

`dsh-agents` 将角色名册与团队编制持久化为宿主权威账本，每位成员可独立钉住名称、Agent 预设、沙箱权限、模型路由、思考强度与专属简报；既可随时单独点播某一成员开启会话，也可一键发起整队 Agent Teams 协同攻坚。成员也可绑定外部 CLI Harness（Claude Code、Codex、Kimi Code、Antigravity）直接运行 CLI，或经 `dsh-ssh` 在远端主机执行；Harness 运行使用持久流式会话，进度实时显示在原生工具卡片、会话面板活动与小队面板，可追加消息、取消并支持自动/手动权限审批。当宿主挂载官方 `agentTeams` 运行时会自动对接协同，不重复造轮子。

</details>

<details>
<summary><strong>试穿主题皮肤后如何还原？能否只安装单个插件或单独皮肤？</strong></summary>

皮肤中心支持免落盘预览：点击试穿即刻生效预览，关闭预览面板或切换离开即恢复原貌，只有点击“应用”才会写入磁盘。如果不需要全家桶，可单独安装 `@linxin666/dsh-client-ui-skin-center` 或任意单个功能包；聚合包内置行统一带 `web-ui-` 前缀，与独立安装包共存时宿主会自动去重。

</details>

<details>
<summary><strong>如何监控 DeepSeek 及其他大模型的 Token 消耗与余额？</strong></summary>

安装 `dsh-usage` 后，可在“设置 → 使用统计”查看按日汇总的输入、输出与缓存 Token 消耗及 30 天按模型消费趋势；针对 DeepSeek 官方通道提供峰谷分时计费估算，对 Kimi、GLM、MiniMax、OpenCode Go、Codex / ChatGPT 等兼容供应商定时查询余额与编程套餐重置进度，每消耗 100 万 tokens 在 Token 银行铸造 1 枚可分享的“鲸元券”。

</details>

## 已知限制

- 任务看板由后端 Host 进程统一调度，关闭前端标签页不影响任务执行；但若宿主进程停止或操作系统关机睡眠，处于离线期间的触发点将直接跳过不补跑。可选的电源保护仅阻止系统闲置睡眠，无法阻止用户主动合盖、手动休眠或电源切断，技术细节见 [dsh-task-board README](packages/dsh-task-board/README.zh.md)。
- SSH 凭据（密码与私钥口令）保存在本地 `~/.dsh/dsh-ssh.json` 文件中（文件权限为 0600）；在网络中断重连时可能重新发送非幂等命令，终端输出保持原样返回不执行脱敏，安全规范见 [dsh-ssh README](packages/dsh-ssh/README.zh.md)。
- 手机 App 流式交互经隧道或中继转发，广域网往返延迟叠加在每次更新上；固定域名中继比裸快速隧道多一跳，两者均可使用。
- 从源码构建全仓需要 Node.js >= 24.22.3 / >= 26.13.1 与 pnpm 工具链，直接从 npm 安装不受此限制。

## 社区

欢迎加入社区交流群，与开发者及其他用户探讨使用技巧、反馈使用问题或提出新功能建议。

扫描下方二维码加入“DSH Web 交流群”：

<img src="docs/community-center.jpg" alt="DeepSeek Harness DSH Web 用户与开发者交流群二维码" width="240">

也可以通过 [Discord 社区](https://discord.gg/JdKTTdpUH) 进行交流，或前往 [GitHub Issues](https://github.com/zhu1090093659/dsh-web/issues) 提交缺陷报告与功能需求。


### 关键词索引（Keywords & Topics）

`DeepSeek` · `DeepSeek Harness` · `DSH` · `DeepSeek Web` · `DeepSeek Web UI` · `DeepSeek Web GUI` · `DeepSeek 网页版` · `DeepSeek 桌面客户端` · `DeepSeek Desktop` · `DeepSeek-V4.1` · `DeepSeek-V4.1-Flash` · `梁神模式` · `LiangShen Mode` · `Programmatic Tool Calling` · `PTC` · `智能体小队` · `Agent Squads` · `Agent Teams` · `实时浏览器视图` · `Live Browser View` · `CDP Browser Automation` · `DeepSeek 插件` · `DeepSeek 扩展` · `dsh-market.com` · `DeepSeek 创意工坊` · `DeepSeek 任务看板` · `DeepSeek 定时任务` · `DeepSeek Cron 自动化` · `DeepSeek 手机版` · `DeepSeek 远程控制` · `DeepSeek 手机 App` · `DeepSeek SSH 终端` · `DeepSeek 服务器运维` · `DeepSeek Token 统计` · `DeepSeek 余额查询` · `DeepSeek API 费用` · `Token 银行` · `DeepSeek 主题` · `DeepSeek 皮肤` · `DeepSeek 动态壁纸` · `Wallpaper Engine` · `DeepSeek 桌面宠物` · `DeepSeek 预设中心` · `DeepSeek 会话归档` · `MCP` · `多智能体协作` · `AI Agent 工作台` · `AI 编程助手` · `开源智能体`

### 友情链接

- [LINUX DO](https://linux.do) — 有理想的技术社区。
- [dshfind](https://dshfind.com) — 面向 DeepSeek Harness 的学习与分享社区，聚合论文精读、插件超市与用户排名。

## 商务合作

欢迎各类技术交流、生态集成、定制开发与商业合作。如有合作意向，欢迎通过邮件联系我们：[chunlinzhu666@gmail.com](mailto:chunlinzhu666@gmail.com)。

## 参与贡献

- 提交代码前请查阅 [CONTRIBUTING.md](CONTRIBUTING.md)；涉及用户界面的修改请附带测试用例或验证截图；
- 提交信息严格遵循 Conventional Commits 规范（例如 `fix(task-board): 修复状态同步问题`），代码、文档与 commit 信息全程杜绝使用 emoji；
- 新建插件请使用标准脚手架生成：`node scripts/dsh-plugin-new <name>`；新建皮肤请在 [dsh-skins](https://github.com/zhu1090093659/dsh-skins) 仓用 `node scripts/dsh-skin-new.cjs <id>` 生成；
- 提交前请确保通过本地质量门禁：`pnpm typecheck && pnpm test && pnpm docs:check`；完整开发流程见 [docs/development.md](docs/development.md)。

## 许可证

本仓库采用 [Apache-2.0](LICENSE) 许可证授权。引入第三方代码必须严格保留原始 LICENSE 与作者署名；具有活跃上游的第三方项目优先以 npm 依赖或 fork 方式引入，避免直接复制代码。

### 来源与版权

<details>
<summary>第三方来源与版权登记（点击展开 · 插件 / 皮肤 / 宠物）</summary>

**插件**

- **dsh-task-board / dsh-task-board-github / dsh-task-board-remote / dsh-task-board-ssh / dsh-task-board-team / dsh-agents / dsh-agents-claude-code / dsh-agents-codex / dsh-agents-kimi-code / dsh-agents-antigravity / dsh-browser-view / dsh-win-bash / dsh-pet / dsh-preset-center / dsh-remote-bridge / dsh-web-settings / dsh-ssh / dsh-skill-explorer / dsh-market / dsh-plugin-manager / dsh-community-plugins / dsh-web-all / dsh-liangshen / dsh-session-id / dsh-usage / dsh-session-archive / dsh-i18n / dsh-diagrams** — 本仓库原创（zhu1090093659），Apache-2.0（zhu1090093659；`dsh-win-bash` 随包分发的 Git for Windows / MSYS2 运行时载荷许可证与来源清单见 [PROVENANCE.md](packages/dsh-win-bash/PROVENANCE.md)）
- **dsh-diagrams** — 随包分发 [mermaid](https://github.com/mermaid-js/mermaid) 运行库（MIT）：构建时从 npm 的 `mermaid` 包复制到 `lib/assets/mermaid.min.js` 并由宿主路由伺服，仓库不提交任何第三方源码；本包自身代码为本仓库 Apache-2.0（zhu1090093659）
- **dsh-ssh** — 依据 [badseal/ssh-skill](https://github.com/badseal/ssh-skill) 的能力清单实现；代码为本仓库 Apache-2.0（zhu1090093659），上游能力清单归属 badseal/ssh-skill
- **社区插件索引** — 152 项外部插件，来源与版权由各作者声明，登记于 [community.json](https://github.com/zhu1090093659/dsh-community-plugins/blob/main/community.json)，可在「设置 → 创意工坊」与 dsh-market.com 查看

**皮肤（第三方作者或第三方素材）**

- **maid-atelier / orca-link** — [Small-tailqwq/dsh-deep-whale](https://github.com/Small-tailqwq/dsh-deep-whale)，CC BY-NC-SA 4.0；署名链见包内 LICENSE/NOTICE（maid：上善 → zipzip → Small-tailqwq；orca：上善 → Small-tailqwq）
- **phoebe-atelier** — [Theater-ahyeon/phoebe-atelier](https://github.com/Theater-ahyeon/phoebe-atelier)，CC BY-NC-SA 4.0；角色「菲比」版权属库洛游戏（Kuro Games，《鸣潮》），AI 辅助同人再创作仅供非商业使用（署名链见包内 LICENSE/NOTICE）
- **cyber-night** — logan0116；代码按仓库许可，背景图由作者以 OpenAI GPT 生成并按 CC0 1.0 贡献公有领域
- **future-window** — zhuqin；背景与装饰原件 Apache-2.0（包内 LICENSE/NOTICE，attribution 见 skin.json）
- **matrix** — 贡献者 seanchen 原创（Matrix 深夜护眼暗色皮肤），Apache-2.0（seanchen 声明）
- **blue-fantasy** — powerdog996（DreamSkin 社区）× dsh-web 适配；皮肤目录内未附第三方许可声明（待作者确认补声明）
- **whalechan-harness** — [online111111/whalechan-dsh-theme](https://github.com/online111111/whalechan-dsh-theme) 的 Whale-chan Theme contributors；角色方向参考 [Neko3000/deepseek-whalechan](https://github.com/Neko3000/deepseek-whalechan)，CC BY-NC-SA 4.0，完整署名与非官方声明见皮肤目录 LICENSE/NOTICE
- **deep-current** — Twelveeee；皮肤目录内未附许可声明（待作者确认补声明）
- **furina** — 立绘/角色素材 sclass53，皮肤代码 zhu1090093659（目录内 LICENSE 为 BSD-3-Clause）；角色「芙宁娜」版权属米哈游（《原神》），作为粉丝创作使用
- **harbor** — moeblack；皮肤目录内未附许可声明（待作者确认补声明）
- **miku** — 立绘素材 涂山苏苏，皮肤代码 zhu1090093659；角色「初音未来」版权属 Crypton Future Media, INC.（Piapro Character License）
- **pink-sakura** — 立绘素材 guomengjia618-dot，皮肤代码 zhu1090093659（目录内 LICENSE 为 Apache-2.0）
- **war-thunder** — 皮肤代码为本仓库（Apache-2.0）；背景美术与启动器星徽取文本机 War Thunder 游戏客户端，版权归 Gaijin Entertainment，仅供个人非商业使用（见 skin.json attribution）
- **blue-throated-bee-eater** — 皮肤代码为本仓库（dsh-web，Apache-2.0）；背景照片 Kriangsak Hongchumpae 摄（Wikimedia Commons，CC BY-SA 4.0，已缩放重压缩；许可与署名链见目录内 NOTICE 与 skin.json attribution）
- **whale-maid（鲸鱼娘·望海）** — 皮肤工程与两张背景插画、装饰 SVG 均为 stushansusu 原创；按 CC BY-NC-SA 4.0 发布（目录内 LICENSE，attribution 见 skin.json）

> 其余皮肤（mint / whale-song / whale-mom / dragon-heir / minecraft / trading / summer-liquid-glass / wallpaper-exclusive / xp）为本仓库原创，Apache-2.0。

**宠物**

- **ouo-neko** — Pessimist0906，MIT（贡献记录见 [PR #1118](https://github.com/zhu1090093659/dsh-web/pull/1118) 与 dsh-pet [THIRD_PARTY_NOTICES.md](https://github.com/zhu1090093659/dsh-pet/blob/main/THIRD_PARTY_NOTICES.md)）
- **whale / whale-refined** — 基于 DeepSeek wordmark 衍生的鲸鱼挂件（MIT / BSD-3-Clause；材料与声明见 dsh-pet THIRD_PARTY_NOTICES.md）
- **miku** — 立绘素材 涂山苏苏，MIT；角色「初音未来」的名称、形象与肖像权归 Crypton Future Media, INC.（Piapro Character License）
- **jyn（女仆鲸鱼娘）** — 11726，MIT（贡献记录见 [PR #1362](https://github.com/zhu1090093659/dsh-web/pull/1362)）
- **doro（朵拉）** — stushansusu，MIT（贡献记录见 [PR #1630](https://github.com/zhu1090093659/dsh-web/pull/1630)）；角色「doro」是《胜利女神：妮姬》桃乐丝（Dorothy）的非官方同人二创／梗衍生形象，角色及相关权利归 SHIFT UP 所有，素材仅限个人非商业使用，与官方无关（详见 [THIRD_PARTY_NOTICES.md](https://github.com/zhu1090093659/dsh-pet/blob/main/THIRD_PARTY_NOTICES.md)）
- **blue-throated-bee-eater（蓝喉蜂虎）** — 本仓库原创（dsh-web，Apache-2.0；贡献记录见 [PR #1402](https://github.com/zhu1090093659/dsh-web/pull/1402)）
- **starry-doll（星夜人偶）** — Theater-ahyeon，CC BY-NC-SA 4.0（仅限非商业使用）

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
  <a href="https://github.com/ch1bug"><img src="https://github.com/ch1bug.png?size=64" width="48" height="48" alt="ch1bug" title="ch1bug" /></a>
  <a href="https://github.com/suharvest"><img src="https://github.com/suharvest.png?size=64" width="48" height="48" alt="suharvest" title="suharvest" /></a>
  <a href="https://github.com/chemmy-11"><img src="https://github.com/chemmy-11.png?size=64" width="48" height="48" alt="chemmy-11" title="chemmy-11" /></a>
  <a href="https://github.com/4evercool"><img src="https://github.com/4evercool.png?size=64" width="48" height="48" alt="4evercool" title="4evercool" /></a>
  <a href="https://github.com/Menghuan1918"><img src="https://github.com/Menghuan1918.png?size=64" width="48" height="48" alt="Menghuan1918" title="Menghuan1918" /></a>
  <a href="https://github.com/wingsky-1"><img src="https://github.com/wingsky-1.png?size=64" width="48" height="48" alt="wingsky-1" title="wingsky-1" /></a>
  <a href="https://github.com/PerryLink"><img src="https://github.com/PerryLink.png?size=64" width="48" height="48" alt="PerryLink" title="PerryLink" /></a>
  <a href="https://github.com/Qinling-Melon-Farmers"><img src="https://github.com/Qinling-Melon-Farmers.png?size=64" width="48" height="48" alt="Qinling-Melon-Farmers" title="Qinling-Melon-Farmers" /></a>
  <a href="https://github.com/JiewiW"><img src="https://github.com/JiewiW.png?size=64" width="48" height="48" alt="JiewiW" title="JiewiW" /></a>
  <a href="https://github.com/Xeehho"><img src="https://github.com/Xeehho.png?size=64" width="48" height="48" alt="Xeehho" title="Xeehho" /></a>
  <a href="https://github.com/isdoge"><img src="https://github.com/isdoge.png?size=64" width="48" height="48" alt="isdoge" title="isdoge" /></a>
  <a href="https://github.com/EricWang1358"><img src="https://github.com/EricWang1358.png?size=64" width="48" height="48" alt="EricWang1358" title="EricWang1358" /></a>
  <a href="https://github.com/Small-tailqwq"><img src="https://github.com/Small-tailqwq.png?size=64" width="48" height="48" alt="Small-tailqwq" title="Small-tailqwq" /></a>
  <a href="https://github.com/TiankunDai"><img src="https://github.com/TiankunDai.png?size=64" width="48" height="48" alt="TiankunDai" title="TiankunDai" /></a>
  <a href="https://github.com/oh-wang"><img src="https://github.com/oh-wang.png?size=64" width="48" height="48" alt="oh-wang" title="oh-wang" /></a>
  <a href="https://github.com/GreenLv"><img src="https://github.com/GreenLv.png?size=64" width="48" height="48" alt="GreenLv" title="GreenLv" /></a>
  <a href="https://github.com/skymecode"><img src="https://github.com/skymecode.png?size=64" width="48" height="48" alt="skymecode" title="skymecode" /></a>
  <a href="https://github.com/taekchef"><img src="https://github.com/taekchef.png?size=64" width="48" height="48" alt="taekchef" title="taekchef" /></a>
  <a href="https://github.com/guo6x"><img src="https://github.com/guo6x.png?size=64" width="48" height="48" alt="guo6x" title="guo6x" /></a>
  <a href="https://github.com/LittleDarkZero"><img src="https://github.com/LittleDarkZero.png?size=64" width="48" height="48" alt="LittleDarkZero" title="LittleDarkZero" /></a>
  <a href="https://github.com/z953218350"><img src="https://github.com/z953218350.png?size=64" width="48" height="48" alt="z953218350" title="z953218350" /></a>
  <a href="https://github.com/xiaoyuyu6420"><img src="https://github.com/xiaoyuyu6420.png?size=64" width="48" height="48" alt="xiaoyuyu6420" title="xiaoyuyu6420" /></a>
  <a href="https://github.com/spacexun2"><img src="https://github.com/spacexun2.png?size=64" width="48" height="48" alt="spacexun2" title="spacexun2" /></a>
  <a href="https://github.com/matriox1003"><img src="https://github.com/matriox1003.png?size=64" width="48" height="48" alt="matriox1003" title="matriox1003" /></a>
  <a href="https://github.com/Grivn"><img src="https://github.com/Grivn.png?size=64" width="48" height="48" alt="Grivn" title="Grivn" /></a>
  <a href="https://github.com/ads4395-prog"><img src="https://github.com/ads4395-prog.png?size=64" width="48" height="48" alt="ads4395-prog" title="ads4395-prog" /></a>
  <a href="https://github.com/JsonFish"><img src="https://github.com/JsonFish.png?size=64" width="48" height="48" alt="JsonFish" title="JsonFish" /></a>
  <a href="https://github.com/Abyss-Seeker"><img src="https://github.com/Abyss-Seeker.png?size=64" width="48" height="48" alt="Abyss-Seeker" title="Abyss-Seeker" /></a>
  <a href="https://github.com/dickpy"><img src="https://github.com/dickpy.png?size=64" width="48" height="48" alt="dickpy" title="dickpy" /></a>
  <a href="https://github.com/DDDMUC"><img src="https://github.com/DDDMUC.png?size=64" width="48" height="48" alt="DDDMUC" title="DDDMUC" /></a>
  <a href="https://github.com/suyicon"><img src="https://github.com/suyicon.png?size=64" width="48" height="48" alt="suyicon" title="suyicon" /></a>
  <a href="https://github.com/web-flow"><img src="https://github.com/web-flow.png?size=64" width="48" height="48" alt="web-flow" title="web-flow" /></a>
  <a href="https://github.com/YEYUbaka"><img src="https://github.com/YEYUbaka.png?size=64" width="48" height="48" alt="YEYUbaka" title="YEYUbaka" /></a>
  <a href="https://github.com/xohmai"><img src="https://github.com/xohmai.png?size=64" width="48" height="48" alt="xohmai" title="xohmai" /></a>
  <a href="https://github.com/online111111"><img src="https://github.com/online111111.png?size=64" width="48" height="48" alt="online111111" title="online111111" /></a>
  <a href="https://github.com/Zacklinkk"><img src="https://github.com/Zacklinkk.png?size=64" width="48" height="48" alt="Zacklinkk" title="Zacklinkk" /></a>
  <a href="https://github.com/Richard-Peng402"><img src="https://github.com/Richard-Peng402.png?size=64" width="48" height="48" alt="Richard-Peng402" title="Richard-Peng402" /></a>
  <a href="https://github.com/Noob-stupid"><img src="https://github.com/Noob-stupid.png?size=64" width="48" height="48" alt="Noob-stupid" title="Noob-stupid" /></a>
  <a href="https://github.com/BlessedWithLuck1105"><img src="https://github.com/BlessedWithLuck1105.png?size=64" width="48" height="48" alt="BlessedWithLuck1105" title="BlessedWithLuck1105" /></a>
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
