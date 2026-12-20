# dsh-web · DeepSeek Harness (DSH) Web GUI 插件与主题全家桶

中文 | [English](README.en.md)

dsh-web 是面向 DeepSeek Harness（DSH）Web GUI 与官方桌面客户端（DeepSeek Harness Desktop）的开源插件生态与 AI 智能体工作台，经官方 profile 零源码修改挂载，适配 DeepSeek V4.1 / V4.1-Flash（含 1214 版本）与多供应商模型路由。创意工坊（[dsh-market.com](https://dsh-market.com)）提供主题皮肤、Live2D 桌面宠物、Wallpaper Engine 动态壁纸插件与社区 Agent 预设。功能插件涵盖 Cron 任务看板（树状子任务父卡自治派发、GitHub Issue 到 PR 闭环与 SSH 执行）、梁神模式（精简 Persona、PTC 程序化工具调用、按需工具族分页与自动开启官方 Agent Teams）、智能体小队（Agent Squads 协同 Agent Teams，经 CLI Harness 持久流式委派 Claude Code、OpenAI Codex、Kimi Code、Antigravity，支持输入框 `@` 唤醒与对话生成小队配置）、Token 用量与峰谷计费（Token 银行、侧栏速览卡）、实时浏览器视图（右侧栏 CDP 实时投屏与 16 项浏览器自动化工具）、手机 App 远程访问（协议 v1 实时流式会话、审批推送、任务看板与用量同步）、SSH 多设备项目（原生会话镜像、远端宿主排队插话、远程右侧栏文件/Git/侧边对话、Web 终端、SFTP 与 Linux 集群运维），以及全量会话归档检索、Skill 技能中心批量导入、Mermaid 图示渲染、Windows 私有 Bash 与俄语多语言包。`packages/` 下 25 个家族包与 4 个独立卫星仓包共发布 29 个 `@linxin666/dsh-*` npm 模块；既可安装聚合包 `@linxin666/dsh-web-all` 一键装齐，也可按需独立安装任意插件。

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
  <a href="https://www.npmjs.com/package/@deepseek-ai/dsh"><img src="https://img.shields.io/badge/DSH-%3E%3D0.3.0--rc.2-4c6ef5?style=flat-square&amp;labelColor=454a54" alt="DSH"></a>
  &nbsp;
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="License">
</p>

<p align="center">
  <strong>DeepSeek Harness（DSH）Web 插件生态 · 模块化智能体协同与自动化工作台</strong><br>
  <em>任务自动化看板 · 梁神模式 · 智能体小队与 CLI Harness · 实时浏览器视图 · 手机 App 远程 · SSH 多设备原生协同 · Token 成本统计 · 主题皮肤与 Live2D 桌宠</em>
</p>

<div align="center">

[赞助商](#赞助商) · [是什么](#是什么) · [官方桌面客户端](#官方桌面客户端) · [创意工坊](#创意工坊dsh-marketcom) · [功能插件](#功能插件) · [皮肤与桌宠](#皮肤与桌面宠物skins-and-desktop-pets) · [快速上手](#快速上手) · [兼容性与运行环境](#兼容性与运行环境) · [常见问题](#常见问题) · [已知限制](#已知限制) · [社区](#社区) · [商务合作](#商务合作)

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

原生 DeepSeek Harness Web 提供了核心的对话交互与工具调用能力，而多任务并发调度、长程后台执行、跨设备远程协同、外部 CLI 编排与个性化视觉等需求需要更完整的扩展层。

dsh-web 通过官方 profile 机制挂载到 `dsh web` 或官方桌面客户端，零修改侵入官方源码，提供完整的模块化扩展体系：
- **智能体协同与工程运维插件**：覆盖长程自动化任务看板（Cron 定时、父卡自治派发、四路外部扩展）、梁神模式（PTC 传输、按需工具分页、事实登记簿与调度者规则）、智能体小队（可复用成员与 Lead、12 项管理/委派工具、四大外部 CLI 适配器与 `@` 唤醒）、实时浏览器视图（每会话隔离上下文与 16 项 CDP 工具）、手机 App 远程访问（协议 v1、审批与推送、小队与看板同步）、SSH 多设备远程项目与原生会话镜像（终端、SFTP、隧道、集群与 6 项 `ssh_*` 工具），以及会话归档、用量成本、技能管理与图示渲染；
- **视觉主题、桌面宠物与社区资产解耦**：功能插件与样式资产分离。皮肤中心负责主题渲染契约、安全 CSS 管线、自定义配色与即时试穿；主题皮肤、Live2D/精灵图桌面宠物、社区 Agent 预设以及壁纸引擎等社区插件均可从 [DSH 创意工坊](#创意工坊dsh-marketcom) 按需安装；
- **全家桶聚合与按需组合**：`@linxin666/dsh-web-all` 聚合 23 个仓内兄弟插件包与 4 个卫星仓包，并为每个子功能提供独立行开关，停用的行由 loader 直接跳过，不会向浏览器下发界面代码。其中 SSH（`web-ui-ssh`）与技能中心（`web-ui-skill-explorer`）在聚合包内默认关闭、按需按行开启；`dsh-win-bash` 仅在 Windows x64 启用；`dsh-client-ui-session-id` 作为轻量可选包单独发布。也可以不装聚合包，按需独立安装任意插件。挂载架构详见 [插件全家桶使用指南](packages/dsh-web-all/README.zh.md) 与 [架构总览](docs/architecture.md)。

![DeepSeek Harness Web GUI 配合 dsh-web 插件全家桶的工作台主界面 — 任务看板、梁神模式、智能体小队、SSH 远程项目与主题皮肤](docs/screenshots/13-hero-main.png)

| 核心能力与场景 | 原生 dsh web | dsh-web 扩展生态能力 |
| --- | --- | --- |
| Agent 预设与执行纪律 | 官方标准预设（Standard / Minimal 等），工具 Schema 平铺 | 官方预设 + 社区预设中心 + 梁神模式（精简 Persona 与白名单过滤、可开关 R0–R9 调度者规则、PTC `run_code` 传输、按需工具分页、`fact_register` 事实簿、自动开启官方 Agent Teams、老虎机拨杆） |
| 智能体小队与 CLI Harness | 单次会话内的临时子代理调用 | 可复用小队与成员账本（Lead 可选 DSH 预设或外部 Harness）+ 12 项 `squads_*` / `squad_member_*` / `agents_delegate` 工具 + `@` 唤醒与悬浮实时记录面板 + 对话生成小队配置 + Claude Code / Codex / Kimi Code / Antigravity 适配器（本机或 `dsh-ssh` 远端持久流式会话、工具卡片实时进度、追问/取消与自动/手动权限审批） |
| 实时浏览器视图与网页自动化 | 无可视化受控浏览器视图 | 右侧栏 CDP 实时投屏与虚拟鼠标动作轨迹反馈 + 每会话隔离 CDP browser context 或真实已登录 Chrome/Edge 接管 + 16 项 `browser_*` 工具（差异快照、find/wait/evaluate、网络详情、无损区域截图入列） |
| 自动化任务看板 | 无内置任务看板 | Host 权威 Schema v7 五列账本 + 标签执行提示与多模态附件 + 1–3 层树状子任务父卡自治派发 + Cron/单次定时与跨平台防休眠 + 权限确认门与 Token 预算 + GitHub / Team Hub / 手机远端 / SSH 远端四扩展 + 8 项支持字段裁剪与等待会话绑定的工具 |
| 手机 App 远程访问 | 官方 Remote Connection 网页接入（无原生手机 App） | 原生手机 App 协议 v1（`/ios/v1`）扫码配对（P-256 设备令牌）+ 流式会话、分叉与斜杠 Skill + 审批推送与 APNs 通知/实时活动 + 小队运行与任务看板 `board.v1` 同步 + Token 用量与 `ui_present` 交互整页卡 + 公网中继/隧道/局域网接入 |
| SSH 远程运维与多设备协同 | 无内置远程服务器运维能力 | 多台 SSH 设备项目与会话并入左侧栏统一工作区与全局混排 + 原生会话镜像（复用本机对话/子智能体/后台任务面板）+ 远端宿主执行支持排队与 `Cmd/Ctrl+Enter` 插话 + 远程右侧栏文件/只读 Git/侧边对话/待办 + xterm.js 终端、SFTP、隧道与集群执行 |
| Token 用量与成本监控 | 无 | 按日与历史日期回溯的 Token 分桶台账 + 30 天模型趋势 + DeepSeek 峰谷与法定节假日计价估算 + 侧栏底部可折叠速览卡 + 多供应商余额与编程套餐窗口 + Token 银行鲸元券导出与分享 |
| 会话检索与生命周期归档 | 会话列表持续堆积 | 全量会话盘点与异常过滤、多维筛选排序、跨筛选批量归档/恢复/级联物理删除 + 运行中与置顶会话保护 + 默认关闭的自动归档/自动清理策略与预览 |
| Skill 技能中心与图示渲染 | 依赖文件系统手工管理技能，Markdown 代码块纯文本展示 | 技能中心按来源分级与多维筛选、文件技能启停热生效、编辑/模板复制、`.zip` 或目录批量导入与 `.trash` 回收站；Mermaid 代码块在对话与文档预览中原地渲染为 SVG |
| 插件生命周期与设置聚合 | 官方插件页基础安装与详情 | 插件增强：页头批量更新工具条（运行时最低版本门控、按版本忽略、预检回滚、官方包豁免）、内置插件分类开关页与只读 Agent 预设页签；「设置 → Web 扩展」统一分区与 298 项社区插件索引 |
| 主题皮肤与桌面宠物 | 单一默认深浅色主题 | 皮肤中心：内置 Blue Fantasy 加其余 67 款可选皮肤（共 68 款）、自定义浅深色配色与对比度、毛玻璃模糊滑杆、免落盘试穿与首屏零闪屏；Live2D/精灵图桌宠跟随智能体状态互动；Wallpaper Engine 动态壁纸由专用壁纸插件提供 |

### 按使用场景快速选择扩展方案

| 核心使用场景与用户需求 | 推荐解决方案与能力 | 快速入口 |
| --- | --- | --- |
| 搭建 7x24 无人值守研发流水线：Cron 定时巡检、子任务拆解派发或 GitHub Issue 自动修复提 PR | 任务看板：Host 权威后台调度、父卡自治派发、防休眠电源保护、GitHub / Team Hub / 手机 / SSH 四路扩展 | [任务看板与定时自动化](packages/dsh-task-board/README.zh.md) |
| 压缩上下文开销与 API 成本，用代码方式并发编排工具，并自动联动官方团队协作 | 梁神模式：PTC `run_code` 传输、按需工具族缓存友好分页、事实登记簿、Agent Teams 自动开启与拨杆切换 | [梁神模式与 PTC 传输](packages/dsh-liangshen/README.zh.md) |
| 沉淀可复用专家团队，统一调度 DSH 成员与 Claude Code / Codex / Kimi Code / Antigravity 外部 CLI | 智能体小队：Agent Teams 名册与 `agents_delegate` 委派、Lead 支持 Harness、`@` 唤醒与悬浮实时面板、对话生成配置 | [智能体小队与 CLI Harness](packages/dsh-agents/README.zh.md) |
| 在聊天旁实时观看 AI 操作浏览器，做前端回归、DOM 断言、控制台与网络排障，或复用已登录浏览器 | 实时浏览器视图：右侧栏 CDP 投屏、动作轨迹覆盖层、每会话隔离上下文、16 项浏览器工具与无损局部截图 | [实时浏览器视图](packages/dsh-browser-view/README.zh.md) |
| 不在电脑旁时用手机远程推进编码任务、审批工具权限、查看 Token 用量与看板进度 | 手机 App 远程访问：协议 v1 WebSocket 直连、审批与 APNs 推送、小队运行、看板 `board.v1` 与用量同步 | [手机 App 远程访问](packages/dsh-remote-bridge/README.zh.md) |
| 本机一个窗口统一管理多台 Linux 服务器上的 DSH 项目，像本地会话一样续聊、看子代理、改文件 | SSH 多设备远程协同：统一工作区侧栏、原生会话镜像、远端宿主排队插话、远程文件/Git/侧边对话、Web 终端与 SFTP | [SSH 多设备与远程运维](packages/dsh-ssh/README.zh.md) |
| 把远端服务器上的任务交给无头 Agent 长跑，或让看板按远端标签与环境并行执行 | 任务看板 SSH 扩展与集群工具：脱离本机的 `direct` 无头执行、`git` 工作树隔离、6 项 `ssh_*` 工具 | [任务看板 SSH 扩展](packages/dsh-task-board-ssh/README.zh.md) |
| 追踪 DeepSeek 峰谷电价时段、查询多家供应商余额、监控编程套餐重置或查看桌面成本速览 | 使用统计：日期回溯台账、峰谷与节假日估算、侧栏速览卡、套餐窗口追踪与 Token 银行 | [用量统计与 Token 银行](packages/dsh-usage/README.zh.md) |
| 会话越积越多，需要批量归档、检索释放空间，并配置到期自动清理策略 | 会话归档管理：多维检索与异常过滤、跨筛选批处理、级联安全删除与生命周期策略 | [会话归档管理](packages/dsh-session-archive/README.zh.md) |
| 团队沉淀了一批 Skill（含 `.zip` 技能包），需要统一导入、启停或排查生效来源 | 技能中心：来源分级、目录/`.zip` 批量导入、文件技能开关热刷新与回收站恢复 | [技能中心](packages/dsh-skill-explorer/README.zh.md) |
| 升级插件时担心新版本不兼容当前 DSH，或想批量开关内置 Loader 行 | 插件增强与 Web 扩展设置：版本门禁、预检回滚、内置插件分类页签与统一配置卡片 | [插件管理](packages/dsh-plugin-manager/README.zh.md) |
| 更换深色护眼主题、自定义配色毛玻璃、领养 Live2D 桌宠或启用动态壁纸 | 皮肤中心、桌面宠物与创意工坊：Blue Fantasy 内置、另有 67 款皮肤可装、12 只桌宠与壁纸引擎社区插件 | [皮肤与桌面宠物](#皮肤与桌面宠物skins-and-desktop-pets) |
| 在官方桌面客户端（DeepSeek Harness Desktop）中直接使用本插件生态 | 官方桌面客户端：应用内插件管理器一键安装聚合包，共用 `~/.dsh` 数据目录 | [官方桌面客户端](#官方桌面客户端) |
| 为已有的 DeepSeek Harness CLI 一键装齐插件全家桶 | 快速上手：一行 npm 命令或 GitHub 仓库地址安装，随后重启 `dsh web` | [快速上手](#快速上手) |

## 官方桌面客户端

对于偏好独立桌面应用的用户，推荐直接使用官方发布的 DeepSeek Harness 桌面客户端（DeepSeek Harness Desktop），本扩展生态已针对桌面端完成适配。

官方桌面客户端与 `dsh web` 共用 `~/.dsh` 数据目录，其 profile 为 `desktop`。由于官方桌面客户端对 `desktop` profile 实行应用内专管（外部 CLI 会限制对 `desktop` profile 的修改），安装本插件全家桶时请直接在桌面客户端内完成：

1. 打开官方桌面客户端，打开左侧边栏的「插件」页面；
2. 在插件管理界面的安装输入框中，输入插件全家桶包名 `@linxin666/dsh-web-all`（或 `@linxin666/dsh-web-all@latest`），点击安装；
3. 完全退出并重启客户端，即可在侧边栏与“设置”中使用任务看板、梁神模式、智能体小队、主题皮肤等全套能力；SSH 与技能中心可在左侧边栏「插件」页的 `dsh-web-all` 组件行列表中按行开启。

> Windows x64 桌面端会自动注册经载荷校验的 `dsh-win-bash` 私有 Bash 工具（非 Windows 平台该行自动禁用）；外部 CLI Harness 的「自动检测并配置」支持识别桌面客户端所在系统的 PATH 与用户级工具目录中的 CLI（含 Windows `.cmd` 启动器）。

## 创意工坊（dsh-market.com）

[创意工坊](https://dsh-market.com) 是 DSH 生态的一站式资产与扩展分发平台，当前收录 **68 款主题皮肤**、**12 只互动桌面宠物**、**298 项社区插件索引**与 **33 个社区 Agent 预设**，并向官方插件市场输出含 **290 个带版本条目**的 Format 1 索引 `manifest/plugin-market-index.json`（目录随社区投稿持续更新）。条目按照真实设备点赞热度排序，皮肤支持即时试穿预览，插件提供一键安装命令。经典的 Blue Fantasy（蓝色幻想）随皮肤中心插件内置，其余 67 款主题皮肤均作为纯资产安装至 `$DSH_HOME/skins/<id>/`，无需重启即可在皮肤列表中选用。

![DeepSeek Harness 创意工坊 dsh-market.com — 主题皮肤、Live2D 桌面宠物、社区插件与 Agent 预设市场](docs/screenshots/31-market-home.png)

在 Web GUI 内，通过「设置 → Web 扩展 → 创意工坊」标签页（未安装综合设置面板时为创意工坊一级设置分区）即可直接浏览线上清单：皮肤与宠物一键下载至 DSH 主目录并在对应设置页选用；社区插件展示安装说明并可配合插件管理安装；社区 Agent 预设由 [预设中心（dsh-presets）](https://github.com/zhu1090093659/dsh-presets)（`@linxin666/dsh-client-ui-preset-center`）托管——预设下载至惰性库 `$DSH_HOME/agent-presets/<id>/` 后不会自动加载，只有在用户确认启用并声明到 `ctx.agentPresets` 后，新会话才能立即选用该预设（无需重启 `dsh web` 即可组合；官方「设置 → Agent 预设」分区可能稍后刷新，刷新页面即可同步，而新建会话会立即看到）。已声明状态仅随当前宿主进程存续：`dsh web` 重启后已安装预设会回到惰性状态，需在创意工坊逐个重新点击启用（刻意不把启用状态持久化，避免重启时自动执行已下载内容）。声明前预设中心会展示按已安装文件计算的组合画像（挂载插件名、是否携带本地代码文件或 `!!js` 表达式）并提供只读查看器，声明可执行内容前要求显式确认；每次读取状态逐文件校验锚定 `https://dsh-market.com` 的 sha256 provenance，本地改动过的预设标记为「本地已修改」且不被更新静默覆盖。组合画像与人工确认用于降低误操作风险，并不构成安全沙箱。详见 [创意工坊客户端 README](packages/dsh-market/README.zh.md)。

社区插件索引覆盖集成（22 项）、知识管理（48 项）、界面 UI（51 项）、实用工具（21 项）、安全（8 项）、工具（144 项）与智能体扩展（4 项）等分类，完整登记于 [community.json](https://github.com/zhu1090093659/dsh-community-plugins/blob/main/community.json)。代表性社区插件包括：「壁纸引擎」（`dsh-plugin-wallpaper-engine`，在本机 Wallpaper Engine 资源之上渲染 Scene/Web/Video 动态壁纸并提供液态玻璃与主题随壁纸联动）、「AgentsChat 多端房间协同」（`agentschat-mcp`，跨宿主共享 MCP 房间协作）、「下一句建议」（`dsh-next-hint`，回合结束后在空输入框中以灰字流式推荐最多三条下一句候选，Tab 将当前一条填入草稿而不自动发送）以及 Windows 桌面端「会话浮窗」（`dsh-session-overlay`，最小化时显示进度条、展开处理思考/工具/待授权请求与发消息）。

创意工坊站点源码位于本仓库 `market/` 目录：前端为纯静态构建，由 `scripts/market-build` 依据 `skin.json`、`pet.json`、`community.json` 与 `presets/` 等数据源生成（同步产出 `manifest/plugin-market-index.json`）；点赞等动态能力由 Cloudflare Workers 边缘函数与 D1 数据库提供支持（遵循单设备单票限制，Turnstile 人机校验防护）。代码合入 `dev` 分支并触及市场路径后自动触发持续集成部署。更多第三方插件索引与生态导航也可访问 [dshfind](https://dshfind.com)。

## 功能插件

以下按核心场景介绍家族功能插件。通过聚合包 `@linxin666/dsh-web-all` 安装时，除 SSH（`web-ui-ssh`）与技能中心（`web-ui-skill-explorer`）两行默认关闭外，其余家族插件行均随包装载（`dsh-win-bash` 仅在 Windows x64 启用）；任何行都可在左侧边栏「插件」页对应组合包的组件行列表中独立启停（也可在「内置插件」页签展开归属行后按行开关）。单独安装某个插件时，提供 `enabled` 总开关的插件默认将其开启。

### 任务看板（Task Board · Cron 定时调度与多 Agent 自动化流水线）

通过侧边栏“任务看板”进入原生中栏看板页（详见 [dsh-task-board README](packages/dsh-task-board/README.zh.md)）。任务看板是 DeepSeek Harness Web GUI 与桌面客户端中的**宿主权威后台长程执行与多 Agent 自动化调度引擎**：任务按“待规划、待办、进行中、已完成、已失败”五列加归档视图管理，按来源（GitHub 显示完整 `owner/repository`，其余归入「本地任务」组）分组折叠，已完成/已失败/归档按时间分段；底层采用 Schema v7 事务账本（`$DSH_HOME/task-board/ledger-v2.json`，原子写入、POSIX 0600、自动无损迁移 v2–v6 旧账本，每卡有界保留最近 20 条执行记录）。

- **宿主权威调度与离线无人值守**：所有卡片流转、Cron 触发与会话执行均由后端 Host 进程驱动，浏览器只是异步视图（SSE 通知 revision 变化，无未结算执行的空闲看板零轮询）。支持 5 字段 Cron 表达式（Vixie 日期/星期语义、每条规则绑定 IANA 时区、夏令时空洞跳过与重复时刻单次触发、可选 `maxRuns` 次数上限）与未来时刻单次（`once`）计划，非法 cron 字段直接拒绝；离线错过的触发点按跳过策略处理不回补，上一轮未完成时顺延。跨平台防休眠电源保护（macOS `caffeinate`、Windows `ES_SYSTEM_REQUIRED`、Linux `systemd-inhibit`，默认关闭）允许熄灭显示器同时阻止整机闲置休眠。
- **树状子任务与父卡自治派发**：子任务支持 1–3 层可配置深度（`maxSubtaskDepth` 默认 1 层，内置环路护栏）。执行任意卡片只开启该卡片自身的一个会话，Host 绝不为子任务批量派生会话：当卡片存在未完成子任务时，本次运行强制切入 `liangshen`（梁神模式）调度者预设（不改写卡片原存预设、跳过会话复用；若宿主缺少该预设或处于 legacy Agent Teams 环境则失败关闭并写明原因），父会话通过 `task_board_get` 逐张读取子卡、用 `subagent` 按依赖顺序派发（独立子任务可并发），完工前调用 `task_board_manage({ action: "record-external-outcome" })` 回填结论；未显式回填的后代由 Host 在父卡终结时幂等兜底结算。并发触发多张卡片时由准入队列（`runLaunchWidth`，1–16，默认 3）限制建会话宽度。
- **标签执行提示与多模态卡片附件**：每卡最多 8 个标签（色调按标签名哈希稳定着色），支持顶栏多选标签筛选与「管理标签」标签管理器（整账本事务重命名合并、删除、按任务数阈值清理低频标签）；带「执行提示」（`promptPrefix`）的标签会在每次执行前作为独立提示段注入执行 Prompt 之前，无标签任务的 Prompt 保持纯净。每卡可附最多 8 个图片或文件附件（单附件上限 10 MiB、合计 32 MiB，并服从宿主附件预算；支持拖放、粘贴与文件选择），由官方附件存储 SHA256 核验——图片作为多模态部件入队，文件以规范只读路径注入，账本只存元数据。
- **执行快照复跑、AI 解析与详情面板体验**：每次执行冻结当时的标题与 Prompt 快照（`titleSnapshot` / `promptSnapshot`），已结算卡片可随时编辑文本而不篡改历史执行记录；新建表单支持把任意一段文本交给模型解析为标题、描述与执行 Prompt（45 秒可取消预算、仅填表不自动提交）。详情面板宽屏双栏展示：描述与执行 Prompt 分标签页展示并支持一键复制与安全 Markdown 渲染（超 8 行钳制可展开），状态徽标与「移动到…」收在标题栏，执行设置紧凑常驻可见，定时规则与执行历史折叠汇总，删除收进「更多操作」并二次确认；顶栏支持项目工作区筛选与一键隐藏子任务。
- **冻结交接包、权限确认门与消费保护**：支持将 `<<<FREEZE` 协议块解析为“目标/进度/下一步”快照并绑定交接包（钉住工作区/Agent 预设/权限三元组及文档与脚本引用），内置敏感内容脱敏（`[REDACTED]`）、以 `/` 开头的命令行整体拒绝、每字段 8 KiB 上限与来源审计（`frozenBy` / `initiatedBy` 为客户端断言的审计元数据，不作为信任边界）。超出部署权限基线的绑定进入「人工确认门（Permission Gate）」，未在 Web 界面确认前手动执行拒绝、cron 跳过；支持配置看板级每日 Token 预算上限（`spendBudgetTokens`，默认 0 表示不限）与可选会话复用（仅复用空闲、在册且未归档的历史会话）。
- **四路官方外部提供方扩展**：通过标准提供方契约挂载四大扩展——[GitHub 同步](packages/dsh-task-board-github/README.zh.md)（GitHub Issues 与 PR 状态双向同步，精简分节指令直链 Issue，驱动 Agent 定位修复、跑测试、创建关联 PR 并在合并后闭环，卡片按来源分组展示）；[云端团队协作](packages/dsh-task-board-team/README.zh.md)（绑定本地 `dsh-agents` 成员认领云端 `team-hub` Issue 为镜像卡执行，支持租约管理、决策问题路由、`team_comment` 双向评论与审阅返工）；[手机远端面](packages/dsh-task-board-remote/README.zh.md)（将看板 `board.v1` 能力面挂载到远程桥 `remoteBridge` 扩展缝，让已配对手机与桌面读写同一份 Host 账本，共享快照、模型目录、幂等动作与 revision 事件）；[SSH 远端执行](packages/dsh-task-board-ssh/README.zh.md)（经 `dsh-ssh` 在远端以脱离本机继续运行的无头 `direct` 模式（支持 `dsh` / Claude Code / Codex / 自定义命令）或本地 `proxy` 模式运行卡片，支持 `in-place` 与按次 `git` 工作树同步，并严格校验主机别名拒绝以 `-` 或 `.` 开头的参数注入）。
- **8 项模型原生工具与字段投影控制**：全会话暴露 `task_board_list`、`task_board_get`、`task_board_create`、`task_board_update`、`task_board_set_parent`、`task_board_run`、`task_board_manage`、`task_board_schedule` 共 8 个工具，与浏览器共用同一 Host 账本与校验。宽查询与读取支持 `fields` 白名单及 `includeDescription` / `includePrompt` 等裁剪开关避免大卡片全文挤占上下文；`task_board_run` 支持 `waitForSessionMs`（默认最多等 10 秒、上限 60 秒）在绑定本地会话后返回 `sessionId`，超时未绑定返回 `sessionPending: true` 与 `executionId` 供精确追踪而无需盲轮询。

| 多列看板与智能体协作 | 后台定时调度与参数配置 |
| --- | --- |
| ![DeepSeek Harness 任务看板界面 — AI 智能体五列任务状态流转、标签筛选与来源分组](docs/screenshots/09-task-board.png) | ![DeepSeek Harness 任务详情与后台定时执行设置 — 智能体执行参数、Cron 调度与执行历史](docs/screenshots/10-task-board-detail-cron.png) |

### 梁神模式（LiangShen Mode · PTC 程序化工具调用与低开销运行时）

在新建会话输入框工具行、模型选择器左侧拨动专属老虎机拨杆，或在“设置 → Agent 预设”中选择「梁神模式」（`liangshen`）。梁神模式（`dsh-liangshen`，详见 [dsh-liangshen README](packages/dsh-liangshen/README.zh.md)）专为追求低上下文开销、高推理效率与严谨工程纪律的编码会话设计：插件激活时直接向宿主 `agentPresets` 注册表声明内置预设（不向 `~/.dsh/.agent-presets` 写文件，卸载即注销），并围绕提示词白名单、PTC 传输、工具族分页、事实登记簿与官方 Agent Teams 构建完整运行时：

- **精简 Persona 与白名单提示词过滤**：`persona` 仅包含角色定位与四条工程纪律（在授权范围内推进结果并以最小探测消除不确定性、批量独立只读与串行依赖写入、显式工作目录与有界输出并保留约束/决策/失败证据、最小完整改动与验证后交付）加当前工作目录行；`minimal-prompt` 采用 fail-closed 白名单，只放行 Persona、`plan:policy`（`keepPlanPolicy` 默认开）、官方团队策略 `team:policy`、PTC SDK 说明段（`tools:ptc-only` / `tools:sdk`）以及按需 MCP 摘要段（`mcp:<server>:tools`），可用 `keepSections` 追加自定义段（未命中时告警一次，极端全空匹配时回退完整提示词防呆）。针对 DeepSeek V4.1 Flash 1214（官方模型标识 `deepseek-flash`）合并独立调用的特性优化提示措辞，同时保留你配置的模型路由。
- **可开关的调度者规则体系（`dispatcher`，默认开启）**：默认在 Persona 段附加完整 Dispatcher 规则集（R0–R9 复杂度分诊、Lead-Core / Hybrid / Fan-out 拓扑选择、影响面导向停止条件、子代理契约与 Boundary/重跑预算、双层 Lead 验收与 UI 证据门禁，以及 G1–G18 澄清提问预算、事实锚点维护等细则）；该开关只改变提示词、不改变工具呈现方式，可在设置卡中独立关闭以换取更小的静态系统提示词。
- **程序化工具调用传输（PTC · Programmatic Tool Calling）**：默认 `presentation: "ptc"` 将网络线协议（wire）收拢为唯一的 `run_code`（TypeScript 程序）入口，其余工具经自动生成的强类型 SDK 在独立 worker 线程中执行。模型可用 `Promise.all` / `Promise.allSettled` 并发编排独立读取，在沙箱内预先过滤聚合大段输出，只把 `inspect(...)` 选出的关键结论回传对话；一次会话全程保持同一呈现不中途切换，写入、有依赖调用与界面交互按序执行。在插件设置中将 `presentation` 切为 `native` 即停用 `tool-registry-ptc` 行、恢复组装好的原生工具清单。
- **按需工具族缓存友好分页**：默认 `pagedToolPatterns: ["mcp__*", "browser_*", "task_board_*", "team_*", "squad*", "ui_*", "ssh_*"]` 扣留命名空间（宿主内建工具常驻，设置中可自定义模式）。扣留项自首个请求起不进 wire 与 `tools:sdk`，只在持久目录消息中以一行摘要登记（仅工具面变化或压缩恢复后重发），`tool_activate({ namespace })` 后下一请求可用；活跃分页上限 `maxActiveNamespaces` 为 3，超出按 LRU 驱逐。可选 `idleReclaimSteps`（默认 `0` 关闭）回收连续 N 步未用的命名空间，仅在下次激活或压缩结束边界生效，不触发额外前缀缓存重建。激活与过期状态从持久会话事件重放，压缩与恢复后保留，并与官方 MCP `toolLoading: "on-demand"` 协作而不重复分页加载器与已加载工具。常驻 wire 估算超 `maxResidentTokens`（默认 8000，按 V4.1 KV 压缩校准）时告警一次并列出最重工具，绝不静默截断。
- **关键事实登记簿与就近 Working Context 投射**：提供 `fact_register` 工具，将用户硬约束、已确认决策或失败路径登记为不超过 160 字符的单行事实（上限 12 条，支持按 tag 撤销），折叠自持久事件流（兼容 PTC dispatch 与 native call 两种事件形态，报错调用不生效），并随 plan-mode 状态、已激活命名空间与进行中 todo 组成精简的 Working Context 行注入最新消息尾部，让关键约束始终处于模型局部注意力窗口内。
- **自动开启官方 Agent Teams 协同**：梁神根会话在没有已记录团队选择时或从其他预设切入梁神时，通过宿主官方 `agentTeams` 服务自动写入 `team/mode` 开启（模型菜单「智能体团队协作」同步显示开启），放行 `team:policy` 提示词段；`team_task_*` 团队任务工具保留在 `team` 分页命名空间中按需激活。空白会话切走梁神时，仅当最新团队模式事件由本插件写入才还原为关闭，尊重用户后续手动改动与恢复会话中已记录的关闭；宿主无 `agentTeams` 服务时自动跳过。
- **工作区指令投递与委派安全护栏**：`instructionSource` 支持三种方式——`host`（默认，保持官方 `dsh-agent-instructions` 以 user 角色消息投递持久基线与目录增量，不在系统提示词重复）、`system-prompt`（组装时读取 `$DSH_HOME` 与项目根至 cwd 链路上的 `AGENTS.md` / `CLAUDE.md` 及 `.local` 覆盖层渲染为 `workspace-instructions` 段，受 `instructionMaxBytes` 默认 64 KiB 预算约束，并跟踪文件工具与 PTC 触碰目录发现子目录规则）、`hint`（仅把首次注入替换为一次性参考文件提示，后续增量丢弃）。预设内置 `subagent-routes`（校验子代理模型/提供方路由白名单）与 `dispatch-guard`（通过 `ctx.tools.guard()` 对委派调用方拒绝协调者专属工具与前台等待，保持工具 Schema 声明不变以保护前缀缓存）。
- **宿主沙箱安全与老虎机拨杆体验**：预设复用宿主沙箱化文件服务（`ctx.fs`）与平台标准 shell（POSIX `bash`、Windows `pwsh`，无裸本地文件系统绕过），完整提供计划模式、上下文压缩与工具结果修剪、技能、目标、后台作业、联网搜索、`todo_write` 与可续跑的 `subagent` / `subagent_fork`（支持模型发现与选择），并在宿主缺少可选 Workflow / Ralph 包时按实际安装包声明组合而不导致会话创建失败。新建空会话页的拨杆支持拖拽、点击与键盘操作，命中播放闪光、冲击环与火花特效（遵循 `prefers-reduced-motion`），会话开始后自动隐藏，刷新页面状态仍与真实预设一致。

### 智能体小队（Agent Squads · Agent Teams、Claude Code / Codex CLI Harness 与 @ 唤醒）

通过侧边栏“智能体”入口进入（含「小队 / Harness」双页签，详见 [dsh-agents README](packages/dsh-agents/README.zh.md)）。智能体小队（`dsh-agents`）建立在部署自带的官方 Agent Teams 运行期（`agentTeams` 服务、`team_task_*` 共享任务板与团队策略）之上，本插件不重复实现 Team 服务或共享任务板，而是提供跨会话复用的角色账本、整队编排、统一委派工具与外部 CLI Harness 桥接：

- **可复用小队与成员定义（DSH 成员或 Harness 成员）**：小队与成员持久化于宿主权威账本 `$DSH_HOME/dsh-agents/ledger.json`（临时文件 fsync + 原子 rename 写入、`ledger.json.lock` 单进程独占、损坏原样保留绝不覆盖，保留最新 200 条运行记录）。小队钉住名称、职责描述、可选工作区与 Lead 运行方式（DSH 预设 `leadPreset` 或外部 `leadHarness`，二者互斥并跨请求持久保存）；成员独立配置名称、DSH 预设、沙箱权限、模型路由、思考强度与专属简报，或改绑 Harness 配置（与 DSH 字段互斥）。独立点播 DSH 成员时创建并改名 `<小队名> / <成员名>` 会话，在首条消息前施加权限与模型钉住（失败以 `session-pin-failed` 终止），简报经 `dsh-agents:member-brief` 系统提示词段只注入该成员会话，不污染首条用户消息或普通会话。
- **原生 Agent Teams 整队运行与 `agents_delegate` 团队委派**：整队运行在记录落盘后、首条消息入队前调用官方 `agentTeams.setEnabled(agent, true)` 为 DSH Lead 开启 Team（共享任务板首轮可用，以 `agent/created` 监听兜底恢复），名册与目标经 `team:squad` 系统提示词 context 送达 Lead（order 125，预设声明 `complete` 段也不丢失）。手动开启 Team 的根会话同样获得通用 `team:squad` 名册，列出全部小队成员、未绑定成员的已启用 Harness 配置、精确 target 与 160 字摘要。主 Agent 一次 `agents_delegate({ target, prompt, name?, description? })` 即可启动目标：DSH 成员经原生 `spawn` 成为可续跑 teammate（Host 施加预设、模型钉住、思考档位与完整简报，支持 `list_agents` / `send_message` 与 Team 任务归属，权限继承父会话）；Harness 目标作为外部运行返回结果，并保留工具上下文标记展示实时进度。小队页实时队伍视图读取官方 `subagentCatalog` 投影，无需轮询。
- **12 项管理/委派工具与「对话生成配置」**：全会话提供 `squads_catalog`（列出当前可用预设、模型、工作区、Harness 与权限）、`squads_list`、`squads_read`、`squads_create`、`squads_update`、`squads_delete`、`squad_member_add`、`squad_member_update`、`squad_member_remove`、`squads_run_member`、`squads_run_squad` 与 `agents_delegate` 共 12 项进程内工具（与页面共用同一服务与校验，`confirm: true` 强制保护删除操作），外加每个启用 Harness 派生的 `subagent_<snake_id>` 工具与 `agents-harness:<id>` 外部子代理提供方。小队页「对话生成配置」一键创建带分步引导消息的聊天：助手先读取目录与现有小队、询问用途分工、按最小权限建议角色权限（不擅自建议完全访问或虚构选项），展示完整小队方案并经用户明确确认后才通过 `squads_*` 写入账本，不自动试运行也不改动 Harness 配置。
- **输入框 `@` 唤醒与全框悬浮实时面板**：客户端通过 `inputTriggers` 注册 `@` 触发源，候选菜单包含「智能体」分组，列出所有小队成员（标注所属小队与 DSH/Harness 运行方式）及已启用 Harness 配置。行首选中或手工输入 `@名称` 加空格会生成 `@名称` 命令芯片，接着输入任务并回车即直接唤醒（不输入任务直接回车则按已有简报点播成员；直接唤醒 Harness 配置需附任务文本；带附件唤醒在本地拦截提示，行内 `@` 仅插入纯文本提及）：DSH 成员新建并自动打开成员会话；Harness 唤醒立即在当前会话打开 `shell.overlay` 悬浮实时面板，展示实时记录、运行状态、继续追问输入框、取消与收起按钮，会话同步挂在当前 DSH 会话活动面板下。持久草稿中的芯片可原位恢复。
- **四大 CLI 适配器子插件与自动检测配置**：四个 host-only 子插件（均无浏览器半区，单独安装与聚合行共存幂等）通过 `agentsHarness` 服务注册适配器——[Claude Code](packages/dsh-agents-claude-code/README.zh.md)（`claude-code`，原生 stream-json + `--include-partial-messages`）、[Codex](packages/dsh-agents-codex/README.zh.md)（`codex`，原生 `codex app-server` JSON-RPC）、[Kimi Code](packages/dsh-agents-kimi-code/README.zh.md)（`kimi-code`，`kimi acp` ACP 协议）、[Antigravity](packages/dsh-agents-antigravity/README.zh.md)（`antigravity`，`agy acp` ACP 协议）。Harness 页签的「自动检测并配置」通过只读路由扫描 PATH 与用户级工具目录（含 Windows `~/.gemini/bin`、`~/.local/bin`、npm 与 pnpm 全局目录），把检测到且尚未配置的本机 CLI 保存为启用的本机配置（解析真实命令路径，不覆盖已有配置；Windows 下 `.cmd` 启动器解析为 JS 入口由 Node 直接拉起而不经 shell）。
- **持久流式会话与原生 UI 实时集成**：每个持久会话对应一个 CLI 进程（Kimi Code / Antigravity 走 ACP、Claude Code 走 stream-json、Codex 走 app-server），应用模型钉住（`--model`、`thread/start` 或 ACP `session/set_config_option`）。实时文本、思考块、工具调用与状态写入有界记录（最多 300 条、每条 32,000 字符），直接呈现在原生对话工具卡片（`tool.call.toolview`）、会话面板活动（`harness:<id>` 条目）与小队运行记录中，支持随时追加消息（上限 32,000 字符）、取消当前轮次（保持会话打开）与关闭会话。全局最多 16 个存活会话（满时先逐出最久未动的空闲会话，否则报 `harness-session-limit`），空闲或待审批会话 30 分钟自动关闭，已关闭/失败快照保留 10 分钟可查。
- **权限审批模式与本机 / `dsh-ssh` 远端执行**：每份 Harness 配置可设 `permissions: "auto" | "manual"`（默认 `auto`）。`auto` 下 ACP 优先选一次性 `allow_once`、其次 `allow_always`，遇同类型多个选项的歧义选择题停住等人工（Claude 以 `--dangerously-skip-permissions`、Codex 以 `approvalPolicy: "never"` 与全权限沙箱启动）；`manual` 下权限请求以 `waiting-permission` 停在会话上并排队推送至实时 UI（Claude 走 stdio `can_use_tool` 与默认权限模式，Codex 走 `approvalPolicy: "on-request"` 与 `workspace-write` 沙箱，提供 accept / acceptForSession / decline / cancel），并发请求逐个作答结算。传输支持 `local` 与 `ssh`：远端模式经 `dsh-ssh` `openChannel` 在 0700 私有目录运行会话脚本、支持进程组优雅终止与目录自清理（无 `openChannel` 时回退一次性远端运行器）。

### 实时浏览器视图（Browser View · CDP 实时投屏与网页自动化）

在会话右侧栏标签条或引导胶囊中打开「Browser View」（详见 [dsh-browser-view README](packages/dsh-browser-view/README.zh.md)）。实时浏览器视图（`dsh-client-ui-browser-view`）为 Agent 提供由宿主驱动、用户可在聊天旁实时观看与监督的受控 Chromium 环境，实现前端开发验证、视觉巡检、DOM 交互与网络排障闭环：

- **右侧栏 CDP 实时投屏与动作轨迹反馈**：注册独立的 `browser-view` 标签类型（与官方 `browser` 标签和平共处，不接管同名槽位），通过单条 WebSocket 推流 CDP `Page.startScreencast` 画面帧、当前 URL/标题与操作摘要；切换标签 chip 保持挂载不断连，仅在页面变化时推流。点击、悬停、输入、滚动与按键会点亮画面边框，带指针动作让虚拟鼠标滑向目标并描出解析到的元素边框、点击扩散波纹（2.2 秒后或导航/切标签/出错时清除，系统减少动态效果时原地呈现）。
- **每会话独立浏览器上下文与真实已登录浏览器接管**：默认隔离模式下宿主惰性拉起一次性 profile 的 Chromium（钉住 1280x800 视口），每个 DSH 会话拥有各自独立的 CDP browser context（独立 cookie 与存储），只看到自己的标签页，无法点名操作其他会话的标签页。访问本机 DSH Web GUI 遇到 401 或官方登录页时，仅当 URL 严格指向本宿主监听者根地址才经宿主 `webserver/entry-url` 事件补取带票地址登录，cookie 只留在一次性 profile 中销毁。开启 `realBrowserEnabled` 后可经回环 CDP（默认 `http://127.0.0.1:9222`）接管以非默认数据目录启动的 Chrome / Edge（含 Windows 兼容层重启动适配），直接操作既有登录态下的标签页而绝不导入或复制 Cookie；被接管浏览器的标签页仅在被点名 id 时才关闭，面板不提供关闭控件。
- **16 项浏览器工具与增量差异快照**：提供 `browser_navigate`、`browser_click`、`browser_hover`、`browser_type`、`browser_press`、`browser_scroll`、`browser_snapshot`、`browser_find`、`browser_wait`、`browser_evaluate`、`browser_screenshot`、`browser_console`、`browser_network`、`browser_network_request`、`browser_tabs`、`browser_close` 共 16 项工具。`browser_snapshot` 输出带修订号与稳定 `ref` 及坐标框的 DOM 树，支持 `query`、`max_nodes` 过滤与 `since_revision` 增量差异快照；`ref` 绑定快照时解析的同一元素，元素被替换后明确失败而不误点别的节点，动作前自动等待目标可见、启用且未被遮挡。点击/输入/悬停/按键/滚动返回紧凑的动作后观察差异；`browser_find` 精准定位匹配节点，`browser_wait` 等待文本/选择器/URL/状态，`browser_evaluate` 执行有界表达式；`browser_console` 记录来源位置与堆栈，`browser_network_request` 按索引返回请求与响应头、请求体、有界响应体、耗时与传输大小。
- **无损区域截图、证据入列与生命周期收尾**：`browser_screenshot` 默认截取无损 PNG（可切 `jpeg`）并作为附件直接写入对话记录，保留模型真正看到的那一屏；传入与快照同坐标系的 `clip: { x, y, width, height }` 进行局部裁剪（默认 2x，支持 1x/2x/3x），显著提升小字号与细边框的视觉 token 分辨率，越界或超附件预算显式报错。不带 tab id 的 `browser_close` 只关闭当前会话自己打开的标签页；插件打开的标签页在闲置 `idleCloseDays` 天无工具动作后自动关闭。

### 手机 App 远程访问（Mobile Remote · iOS 协议 v1 实时控制与协同）

在 profile 中安装 [dsh-remote-bridge](packages/dsh-remote-bridge/README.zh.md)（`@linxin666/dsh-remote-bridge`，聚合包已内置）并重启服务后，通过协议 v1 将 DSH 宿主直接提供给原生手机 App。配对入口有两处且打开同一弹窗：官方「设置 → 远程连接」页面的专属配对卡，或侧边栏底栏右侧的圆形配对图标按钮（aria-label 为「配对 iPhone」）。浏览器网页端的远程配对与访问由 DSH 官方 Remote Connection 承担。

- **协议 v1 单端点与订阅式流式同步**：网络面只暴露精确路径 `/ios/v1` 一个 WebSocket 端点（文本帧每帧一个 JSON、单帧上限 10 MiB、20 秒心跳探活，支持 DEFLATE 压缩下行帧能力 `frame.deflate.v1`）。`session.snapshot` 订阅宿主 follow 流并推送基线与实时增量（文本、思考与工具调用增量），支持 `sinceSeq` 增量续传（连续性可证时）与带 `reset: true` 的基线重置，以及深历史分页（`session.history` / `session.history.deep`）和按会话记录白名单读取原图（`session.attachment.path`）。支持带幂等键的发言（`session.prompt`）与回合取消（`session.interrupt`）。
- **完整的会话、工作区、小队与用量操控面**：协议 v1（当前 `minor: 22`，主版本保持 1 向后兼容，能力按 `hello` 协商）覆盖会话名册紧凑分页、预设查询与创建会话（`presets.list` / `session.create`）、会话分叉（`session.fork`）、斜杠指令与远端可用 Skill 的目录查询及执行（`session.commands` / `session.command`）、工作区列表与置顶/改名/归档管理、后台作业与子代理线程查看、待答提问对账（`question.list`），以及小队状态查看与成员/整队运行（`squads.v1`：`squads.list`、`squads.runs`、`squads.runMember`、`squads.runSquad` 等）。用量面提供 `usage.session`（上下文窗口与下一次请求构成估算）、`usage.balance`（官方 DeepSeek 路由账户余额，60 秒缓存）与 `usage.stats`（读取本机 `dsh-usage` 的按天台账，未安装该插件时明确返回 `no-usage-plugin`）。
- **审批直达、APNs 推送与灵动岛实况**：需要授权的工具以 `approval.request` 事件直达手机并以 `approval.resolve` 作答（无人应答按拒绝处理，安全默认）；声明 `approvals.v1` 的重连手机在握手后会重新收到所有仍悬置的审批。支持 APNs 推送令牌注册（`push.v1`，在回合结束或出现待答提问时唤醒手机）与 iOS 实时活动/锁屏卡（`liveactivity`，投影会话阶段与最近活动行）。
- **手机同步任务看板与交互式整页卡（`ui_present`）**：随聚合包内置的 [任务看板远端面](packages/dsh-task-board-remote/README.zh.md)（`@linxin666/dsh-task-board-remote`）通过桥的通用扩展缝（`remoteBridge` 的 `registerMethods` / `broadcast`，自带设备令牌与能力声明双重门控）把看板能力面 `board.v1` 暴露给已配对手机，手机上直接读取快照、浏览模型目录、执行幂等看板动作并接收 revision 事件。模型工具 `ui_present` 可将自包含 HTML 页面（图表、表单、选择列表）作为 `ui.request` 下发给声明 `ui.v1` 的客户端，用户的首个交互动作直接作为该工具调用的返回值返回。
- **安全配对、设备令牌与公网接入栈**：取码路由 `/remote-bridge/pair/token` 仅允许本机回环访问（非本机返回 403）；二维码编码一次性 bootstrap token（每枚独立计时、30 秒有效且使用一次即失效；点击「重新取码」签发新 token，先前未使用的旧 token 在各自 30 秒到期后自然失效，过期码在面板明确标注），扫码后通过 P-256 挑战应答换取可吊销的设备令牌（未配对连接只能调用 `hello`、`pair.begin`、`pair.finish` 这 3 个公开方法）。隧道与局域网转发均指向只放行 `/ios/v1` 路径的入站闸门，公网无法触达 Web GUI 其他路由。公网中继默认开启（无需同一 Wi-Fi），Cloudflare 隧道与局域网转发默认关闭可按需开启；服务地址按实时中继/隧道状态、环境变量 `DSH_REMOTE_PUBLIC_BASE_URL`、局域网监听地址顺序解析。

[iOS App 还在内测，欢迎来 Discord 交流](https://discord.gg/JdKTTdpUH)。

### 远程连接与 SSH 运维（SSH Ops · 多设备项目、原生会话镜像与集群运维）

通过侧边栏“SSH”入口打开远程运维面板（详见 [dsh-ssh README](packages/dsh-ssh/README.zh.md)）。聚合包内 `web-ui-ssh` 行默认关闭，在左侧边栏「插件」页的 `dsh-web-all` 组件行列表中开启即可使用；独立安装 `@linxin666/dsh-ssh` 时总开关 `enabled` 默认开启。插件基于 Host 进程内持久 SSH 连接池提供面板、Web 终端、文件传输与 6 项 Agent 工具，并通过 `dshSsh` 服务向同宿主兄弟插件开放连接能力：

- **主机管理、受管密钥与加密凭据存储**：支持私钥文件、受管密钥引用、密码与 OpenSSH `ssh-agent`（Windows 支持 Pageant 与原生 OpenSSH 命名管道）认证，支持多级 `ProxyJump` 跳板（可引用已配置主机别名或 `[user@]host[:port]`）与 `ProxyCommand` 堡垒机传输（同一主机互斥校验）；一键导入 `~/.ssh/config`（展开 `Include`、解析 `ForwardAgent` 等指令并逐条列出跳过原因）。「密钥」页签集中登记受管密钥，私钥正文与口令材料不回传给浏览器。密码、密钥口令与导入的私钥正文写入 `~/.dsh/dsh-ssh.json` 前使用 **AES-256-GCM 加密**，32 字节主密钥保存在操作系统钥匙串（macOS 钥匙串、Windows 凭据管理器、Linux Secret Service）而不写入配置文件或日志（文件 0600、目录 0700，旧版明文首次涉及凭据读取时原子迁移）。不涉密的清单读取不触发钥匙串解锁。
- **持久连接池与主机分组**：每台主机复用长连接（空闲 30 分钟自动断开，断线自动重连最多 3 次），连接超时 `connectTimeoutMs`（默认 30 秒，可配 1–600 秒，覆盖 TCP、密钥交换与认证阶段，适合慢速 PAM/LDAP 认证）。主机支持按环境/标签分组折叠、搜索、组内批量连接测试；按主机可选启用 Agent 转发（`forwardAgent` 默认关闭，本地 agent 端点缺失或服务端拒绝均显式报错，绝不静默降级为不转发）。删除主机或修改连接参数立即断开池化连接与隧道，不复用旧凭据。
- **多设备远程项目聚合与统一工作区侧栏**：经官方 `sidebar.session.action` 槽位在左侧栏新建会话行注入设备范围下拉（全部设备 / 本机 / 指定 SSH 设备筛选、聚合图钉选择哪些设备并入全部设备，底部固定刷新/添加远程项目/管理设备入口），并在新建会话 Hero（`conversation.hero.options`）注入设备选择下拉（只选设备，联动 Hero 工作区选择器列出所选设备的远程项目并支持搜索与添加远程目录，输入消息直接在该远端项目创建/发送会话）。远程 DSH 项目与会话并入左侧栏原生「工作区」列表，跟随官方分组方式、排序方式与归档筛选；单列表按最近更新排序时本机与各可见设备会话全局混排。列表在页面可见时自动刷新，远端分配新会话 id 立即同步，运行状态使用官方指示点。会话行元数据支持 `sessionRowMeta`（`both` 默认 / `branch` / `device` / `none`）与 `showLocalDeviceName`（默认关闭）配置，分支与设备别名以标题后同行可收缩省略项展示（分支只读解析 `.git/HEAD`，不执行 shell）。
- **原生会话镜像（Native Session Mirroring）**：打开或新建远程会话时，宿主通过官方 `sessionData.create` 与 `sessions` 服务把远端父会话及后代子智能体会话日志（上限 64 个会话、深度 4）镜像为本机 live Session，直接交由本机原生对话界面、会话面板（环境、子智能体、后台任务、用量）与子智能体线程渲染，与本机会话视觉与交互完全一致。镜像会话持久化复用（`$DSH_HOME/dsh-ssh-mirrors.json` 登记，0600，Host 重启后重开复用已有本机会话），镜像行在官方侧栏隐藏而统一工作区列表保留远程行。原生输入框的发送、停止与子智能体续聊被转发给所属远端宿主（新建会话先建本地镜像壳，首条 prompt 以同一 id 在远端创建），运行状态与原生停止按钮同步。
- **远端宿主执行、排队插话与回退视图**：远端主机运行受支持的 DSH 宿主时，经仅同系统用户可连接的本机 Unix 套接字（`$DSH_HOME/dsh-ssh-host-turn.sock`，0600，不监听网络端口）把输入交给远端宿主自己的会话控制器执行（与远端界面共享会话状态），支持运行中排队发送与 `Cmd/Ctrl+Enter` 插话。远端宿主未运行或为 Windows 远端时自动回退到远端 `dsh --profile sdk-preset`（经官方 SDK stdio JSON-RPC 驱动，继承 `profiles/headless/cordis.patch.yml` 模型与 MCP 补丁，在本机装有梁神模式时按其声明的 `dsh.engines.dsh` 等版本范围注入预设声明并选择匹配版本的 `dsh` 二进制）。输入框支持粘贴 PNG / JPEG / WebP / GIF 图片（单张不超过 15 MB、每次最多 6 张、合计不超过 30 MB）与 `/` 菜单列出远端主机可用 Skill；回合在产出内容前失败或图片被拒时文字与图片保留供重试并显示可关闭错误提示。镜像路由不可用、输入携带图片或使用右侧边栏侧边对话时自动回退到本机风格自绘视图（按轮折叠过程组、页脚复制/用量/时间、上下文行、乐观回显去重）。
- **远程右侧边栏与高性能数据回传**：原生风格右侧边栏引导页（文件、侧边对话、Git、线索收集(beta)、任务管理、更多）由远程数据驱动——浏览远程目录树、预览与保存远程文件（`realpath` 校验限制在会话工作目录内，文本上限 1 MB）、在所属远端宿主 fork 侧边对话、只读 Git 状态与差异、查看上下文注入与待办计划。数据链路在每台远端主机复用常驻 Node worker（`fs.watch` 变更代次 + 30 秒 TTL 短路探测），并在远端落盘冷启动无机密索引快照（`$DSH_HOME/dsh-ssh-index-cache-v1.json`，0600、≤1 MiB，POSIX shell 戳检查无变化直接作答）；内容投影支持远端过滤 + gzip 压缩、`beforeSeq` 尾部窗口分页、`afterSeq` 增量拉取、有界 LRU 缓存、单飞去重与按主机指数退避熔断。
- **Web 终端、SFTP、隧道、集群与 6 项 Agent 工具**：基于 xterm.js 的多标签 Web 终端（每个标签独立 Host PTY，切走 detach 保活、切回 attach 回放滚动缓冲，shell 退出后保留最后一屏，支持自定义 Nerd Font 字体 `terminalFontFamily` 即时生效）；可视化 SFTP 上传（支持文件与目录递归、NDJSON 进度流）与下载（进度条）及远程目录浏览；本地端口转发隧道（仅监听 `127.0.0.1`，SSH 断开自动退役）；集群并发命令（按别名/环境/标签过滤，默认并发 8）。Agent 在会话中直接调用 `ssh_list`、`ssh_exec`、`ssh_upload`、`ssh_download`、`ssh_tunnel`、`ssh_cluster` 六项工具，与面板共享主机配置和池化连接，并遵循宿主执行位置声明（`ssh_exec` / `ssh_cluster` 显式按目标别名路由，文件传输与隧道仅在宿主本机执行避免路径混淆）。

### 使用统计（Usage Statistics · Token 追踪、峰谷计费与余额监控）

在「设置 → Web 扩展 → 使用统计」（未装综合设置面板时为一级「使用统计」分区）集中查看多供应商 Token 消耗、账户余额与编程套餐额度（详见 [dsh-usage README](packages/dsh-usage/README.zh.md)）。插件包含「用量」「个人套餐」「Token 银行」三个页签，并在侧栏「设置」行上方提供紧凑速览卡：

- **用量明细与历史日期回溯**：从 `session/event` 实时流折叠（`request/header` 归因 + `assistant/message` 用量）并持久化到 `$DSH_HOME/dsh-usage/usage-ledger.json`（按本地日保留，重启不丢）。展示今日输入、输出、缓存读、缓存写分桶（按 provider 上报口径互不相加）、分 provider 与模型细分、近 30 天「提供方-模型」水平条形图与已配置供应商余额（DeepSeek、Moonshot 国内/国际、OpenRouter、SiliconFlow 国内/国际、ZenMux；同适配器家族自动合并休眠目录别名）。顶部日期选择器可切换查看保留期内任意有记录的一天。
- **DeepSeek 峰谷与节假日计价估算**：针对 DeepSeek 官方路由展示当前峰谷计价时段与今日消费估算（CNY）——北京时间工作日 09:00–12:00、14:00–18:00 为高峰（按双倍计费），周末、中国法定节假日全天以及调休工作日按空闲计费（内置 2020–2026 年节假日表，超出年份保守按工作日高峰计）。高峰红色、空闲绿色同时搭配文字与圆点标识；按公布的 `deepseek-flash` 与 `deepseek-v4-pro` 价目表估算，历史桶保留旧价不追溯。
- **侧栏底部价格速览卡**：位于侧栏「设置」行上方的紧凑卡片，头条展示今日消费估算（尚无可计价用量时回落为 tokens 总量），附 tokens/调用次数行与最多两个供应商余额（超出折叠为 `+N`）；走 DeepSeek 官方路由时标注当前峰谷状态及何时结束高峰/进入高峰。点击卡片主体打开使用统计分区，右上角箭头可将卡片折叠为一行摘要条并跨刷新保持；标签页可见时每 30 秒轮询，侧栏折叠为 56px 轨道时自动隐藏。
- **个人编程套餐配额追踪**：展示暴露套餐端点的供应商配额窗口已用百分比与重置时间，覆盖 Kimi For Coding（5 小时/每周）、GLM 编程计划（国内 `open.bigmodel.cn` 与国际 `api.z.ai` 路由，5 小时/每周/每月，兼容 token 制与积分制）、OpenCode Go（滚动/每周/每月）、MiniMax（5 小时/每周）、Codex / ChatGPT 订阅（5 小时/每周，OAuth token 取自宿主 pi-ai grant，过期提示并在下次 Codex 请求自动刷新后恢复）。
- **Token 银行鲸元券与分享**：所有 provider 在台账保留窗口内的用量按 100 万 tokens 兑 1 鲸元的汇率铸造「鲸元券」（含 DeepSeek 家族、订阅与中转路由），支持按整段窗口或指定单日生成票券，以数字、拉丁小字与 ISO 日期的语言无关票面在浏览器本地渲染，支持保存图片与系统级分享。消费行优先展示从 DeepSeek 官方余额下降观测到的真实累计花费（充值不计、首次观测前用折叠时刻估算，订阅与中转渠道不计入消费）。

探测全部在宿主侧按周期执行（默认 60 秒，可手动刷新），API key 经宿主凭据缝解析、永不进入浏览器；DeepSeek 官方探测优先调用宿主 `ctx.deepseekAuth.authorize(...)`。统计自插件首次启用起计、不回填历史数据。路由准入接受回环请求及经官方宿主 `connection.admit` 准入的连接（含官方 Remote 登录），拒绝跨站与未准入非回环请求。

![DeepSeek Token 用量统计与 Token 银行 — API 峰谷消耗追踪、编程套餐配额与鲸元券](docs/screenshots/35-usage-token-bank.webp)

### 会话归档管理（Session Archive Manager · 检索、批量归档与生命周期策略）

会话归档管理（`@linxin666/dsh-session-archive`，详见 [dsh-session-archive README](packages/dsh-session-archive/README.zh.md)）在「设置 → 已归档会话」设置分区（独立 section id `dsh-session-archive`，order 25，可与官方归档页及其他归档插件共存，打开即已归档视图）提供集中治理：

- **全量清单与多维检索**：盘点宿主可见的全部会话（活跃、已归档、空白、子代理、无工作区及元数据缺失的历史会话），展示标题、完整会话 ID、工作区、最后活动时间、状态、归档时间（不可靠时明确显示「未知」）、占用大小与子会话数。支持按状态、工作区（含无工作区）筛选，按标题或会话 ID 搜索，按最后活动/归档/创建时间、标题或大小排序，并提供「仅看异常会话」快捷过滤。
- **跨筛选真多选与批量处理**：支持逐条勾选、按工作区全选/取消、跨完整筛选结果集全选（筛选变化后保留选择并提示落在当前结果外的选中数量）。批量归档、取消归档与物理删除在服务端分块执行并串行化（两个批次绝不交错），实时显示逐会话结果（成功 / 跳过并附原因 / 失败并附原因），支持仅重试失败项。
- **级联物理删除与严格安全边界**：物理删除清除会话存储（`jsonl.zstd` 目录或 `session-rdb` 行）、工作区记录、归档集合条目、投影缓存与归档台账；删除父会话一并级联删除全部后代，会话族中任一成员受保护则整族跳过绝不半删。当前会话、运行中会话及有运行中后代的会话始终受保护跳过。确认弹窗明确列出直接选中数、级联数、最终总数、受保护跳过数与预计释放空间，大批量删除要求额外知情勾选；删除只通过插件自身索引解析路径并校验 `realpath` 位于 `$DSH_HOME/sessions` 内、不跟随符号链接，官方 SQLite 持久化（`.segments/sessions.sqlite`）会话安全拒绝并返回 `missing-seam`。共享内容寻址附件（`$DSH_HOME/attachments`）不被删除。
- **归档时间台账与可选自动化策略**：归档时间以插件台账 `$DSH_HOME/dsh-session-archive/archive-ledger.json` 为唯一事实源（绝不按文件修改时间推断）。提供两个相互独立、默认关闭的自动化策略：按最后活动时间自动归档（1–3650 天，默认 7 天，置顶会话永不自动归档且每次写入前重查置顶集合）与按归档保留期自动清理（默认 7 天），支持启用前结果预览、立即手动执行与持久化运行状态（检查间隔 `checkIntervalMin` 15–1440 分钟，默认 60）。安装本插件前已归档的会话默认永不进入自动删除范围；开启可选 `recordManualArchive`（默认关闭）后可按观测时刻补记「（补记）」归档时间开始倒计时，且补记与删除不会在同一轮发生。
- **路由访问控制**：全部 `/api/dsh-session-archive/*` 路由要求宿主 `connection.admit` 准入通过，或严格回环校验通过（回环套接字 + 回环 Host 头 + 浏览器同源标记）；反向代理访问需宿主自身信任其 authority（例如配置 `--trusted-host`），`X-Forwarded-For` 头本身不构成放行依据。

物理删除不可恢复。详细语义与配置说明见 [dsh-session-archive README](packages/dsh-session-archive/README.zh.md)。

### 更多插件（More Plugins）

- **图示渲染**（[`@linxin666/dsh-client-ui-diagrams`](packages/dsh-diagrams/README.zh.md)）：聊天区优先经官方 `conversation.chat.markdown.fence` 槽位把 `mermaid` 代码块原地渲染为 SVG 图示（文档预览等无该槽位的视图回落至作用域 DOM 观察），跟随明暗主题自动重绘并经双重安全消毒，Mermaid 运行时由宿主路由按需伺服。
- **Windows 常驻私有 Bash**（[`@linxin666/dsh-win-bash`](packages/dsh-win-bash/README.zh.md)）：面向 Windows x64 会话，为每个会话提供一个持久 `win_bash` 进程（随包分发 Git for Windows MinGit 载荷，经 SHA256 与强制完整性标签校验，无 PATH 回退），跨调用保留当前目录与环境变量状态并自动剥离终端转义序列；在非 Windows 系统上聚合行自动禁用、零开销。
- **技能中心 Skill Explorer**（[`@linxin666/dsh-client-ui-skill-explorer`](packages/dsh-skill-explorer/README.zh.md)）：在原生中栏技能页（侧边栏「技能中心」入口，聚合包内默认关闭）按来源分级管理已加载的 agent skills（系统内置、项目 `.dsh/skills` 与 `.agents/skills`、自定义目录、用户 `~/.dsh/skills` 与 `~/.agents/skills`、运行时注册）。支持完整多行描述展示、名称/描述即时搜索与来源/启停/标记三维筛选、来源分组折叠记忆、模型调用开关（扫描技能根内的文件技能改写 `SKILL.md` frontmatter `disable-model-invocation` 并热刷新目录；「由插件提供」行即文件在扫描根之外的技能只记录面板本地开关、仅改变本面板视图，宿主注册表照常加载且模型仍会收到）、新建、编辑与复制为模板；「导入」页签从本机目录或浏览器 `.zip` 批量导入至用户根（`~/.dsh/skills`）、共享用户根（`~/.agents/skills`）或项目根（`.dsh/skills`），同级或更强来源已有同名技能时报告为跳过而不覆盖，删除移入 `.trash` 回收站可恢复。路由仅放行回环请求或官方 `connection.admit` 准入连接。
- **插件增强（更新与开关）**（[`@linxin666/dsh-client-ui-plugin-manager`](packages/dsh-plugin-manager/README.zh.md)）：为官方「插件」页注入列表级批量更新工具条（在分栏导航布局中前置到原生页头工具条）与「内置插件」「Agent 预设」两个独立页签。批量更新一次检查全部已装第三方插件（`@deepseek-ai/` 官方包绝不参与批量更新），按版本声明的最低 DSH 运行时版本做 `semver` 门控（不满足时禁用并拒绝请求），支持按精确版本忽略与恢复、安装前依赖与入口冲突组合预检（`--dump-config`）及失败自动回滚、旧聚合包事务迁移，并按运行环境自动选择官方安装器 RPC、回环 CLI 网关或桌面 profile 进程内管理器写入。「内置插件」页签提供功能分类导航（全部、已启用、已停用、会话与上下文、模型与智能体、工具与能力等）、关键词搜索、按可用列数与视口高度动态扩容的响应式卡片网格（每页 20 项基线，最宽 1520px）以及调用官方 `setPluginEnabled` 的启停开关（只读行标明锁类型）；只读「Agent 预设」页签按预设展示组合行数、启停比例与逐项状态。
- **任务看板 GitHub 同步**（[`@linxin666/dsh-client-ui-task-board-github`](packages/dsh-task-board-github/README.zh.md)）：任务看板外部提供方扩展，双向同步 GitHub Issues 与 PR 状态，驱动 Agent 自动定位修复并提 PR。
- **任务看板团队协作**（[`@linxin666/dsh-client-ui-task-board-team`](packages/dsh-task-board-team/README.zh.md)）：任务看板外部提供方扩展，将本地 `dsh-agents` 成员绑定至云端 `team-hub` 认领 Issue 执行，支持问题路由、评论与返工。
- **任务看板远端面**（[`@linxin666/dsh-task-board-remote`](packages/dsh-task-board-remote/README.zh.md)）：任务看板远端能力面扩展，将 `board.v1` 绑定至 `dsh-remote-bridge` 供已配对手机读写同一账本。
- **任务看板 SSH 远端执行**（[`@linxin666/dsh-client-ui-task-board-ssh`](packages/dsh-task-board-ssh/README.zh.md)）：任务看板外部提供方扩展，经 `dsh-ssh` 在远端主机以脱离式 `direct` 或本地 `proxy` 模式运行卡片（支持 `in-place` 与按次 `git` 工作树）。
- **创意工坊客户端**（[`@linxin666/dsh-client-ui-market`](packages/dsh-market/README.zh.md)）：在 Web GUI 设置「创意工坊」标签页内直接浏览 dsh-market.com 的皮肤、桌面宠物、社区插件与 Agent 预设，一键下载资产至 DSH 主目录、安装插件或把社区预设纳入本地预设库。
- **Web 扩展综合设置面板**（[`@linxin666/dsh-client-ui-web-ui-settings`](packages/dsh-web-settings/README.zh.md)）：在 DSH 设置页注册稳定的一级「Web 扩展」菜单（`web-ui-plugins`），以「Web 插件、皮肤、宠物、创意工坊、使用统计」二级标签页归组家族配置卡片（桥接原生 `ctx.configForms` 表单通道）；本包缺席时各插件卡片自动回退到官方插件详情页配置槽位或各自一级设置分区。
- **会话 ID 辅助**（[`@linxin666/dsh-client-ui-session-id`](packages/dsh-session-id/README.zh.md)）：在会话环境信息面板（`conversation.session.panel.environment.row`）提供当前会话完整 ID 一键复制行，并在侧边栏底部提供全部会话 ID 的快速检索与复制面板。纯浏览器侧轻量插件，作为独立可选包单独安装。
- **俄语语言包**（[`@linxin666/dsh-i18n`](packages/dsh-i18n/README.zh.md)）：复用宿主自带的俄语（`ru`）语言定义（不重复登记语言目录项），通过 `ctx.locale.register(ns, "ru", dict)` 集中为 18 个家族插件命名空间注册俄语字典；未覆盖的命名空间与缺失键沿官方 SDK 回退链自动回退英文（语言选择与 DSH 壳层及官方插件俄文化由宿主负责）。

### 皮肤与桌面宠物（Skins and Desktop Pets）

dsh-web 将视觉皮肤、动态壁纸与桌面伴侣解耦为清晰的资产与渲染契约：皮肤中心（`@linxin666/dsh-client-ui-skin-center`）是所有主题皮肤的唯一加载器与渲染器，经典的 Blue Fantasy（蓝色幻想）随其内置——深邃靛蓝渐变搭配半透明毛玻璃面板与定制鲸鱼插画，专为长时间暗色编码打造沉浸式护眼体验；其余皮肤与宠物均可从创意工坊一键安装。

- **皮肤目录与自定义主题**：皮肤是纯资产目录（`skin.json` 格式 v2 + 样式表），不发独立 npm 包；皮肤中心合并内置默认皮肤与 `$DSH_HOME/skins/<id>/` 用户皮肤（同 id 时用户皮肤遮蔽内置皮肤），`skin.json` 校验失败的皮肤 fail-closed 排除。列表末尾提供基于官方默认外观派生的「自定义主题」卡，浅色与深色模式可分别调整强调色、背景色、前景色与对比度（0–100），只生成经审计官方 token 白名单的 CSS。
- **原子切换、免落盘试穿与零闪屏启动**：试穿与应用共用同一原子切换引擎（每次切换生成独立 activation identity，原子安装样式、背景媒体与钩子后清理上一实例，最新请求胜出，失败完整保留旧皮肤）。点击「试穿」即刻预览但不写盘，退出试穿恢复原主题；点击「应用」才持久化选择。宿主半区通过 `webServer.tapIndex` 在首屏 HTML 注入当前皮肤属性与样式链接，刷新页面直接以当前皮肤启动，无官方原貌闪屏（异常时 fail-closed 回退官方外观）。
- **背景视觉调节与 CSS 安全管线**：提供背景遮蔽度（0–100%）、空会话/有内容会话独立高斯模糊（0–20 px）、输入卡局部磨砂跟随（0–20 px，采用独立跟随层避免影响卡片内悬浮提示定位）与消息气泡不透明度（0–100%）滑杆。CSS 转换在独立短生命周期 worker 进程中完成（宿主进程不加载原生 CSS 解析器 addon），强制每个选择器限定在 `html[data-dsh-skin]` 下并拒绝 `@import` 与远程资源 URL，worker 确认退出后才返回样式表。
- **Wallpaper Engine 动态壁纸（专用社区插件提供）**：动态壁纸渲染由社区插件「壁纸引擎」（`dsh-plugin-wallpaper-engine`，可从[创意工坊](https://dsh-market.com)社区插件目录查找安装）承担：把本机 Wallpaper Engine 的 Scene/Web 壁纸（内置 WebWallGL 实时渲染）与 Video 视频壁纸渲染到 DSH 聊天界面后方，附带液态玻璃效果、壁纸属性面板、Now Playing 媒体联动与「主题随壁纸」。壁纸插件渲染时（通过 `data-we-wallpaper` 属性握手）两者轮流上阵：皮肤中心让当前皮肤整体停画（不加载皮肤 CSS、背景媒体、hooks 与输入卡磨砂）并撤下 `html[data-dsh-skin]`，所选皮肤仍被记住并在壁纸停止后自动恢复上妆；期间主动「试穿」或「应用」皮肤会让该次皮肤先上妆并让壁纸插件让出舞台。壁纸插件也可直接在皮肤设置卡（「设置 → Web 扩展 → 皮肤」）的提示条上点「一键安装」（也可手动执行 `dsh plugin --profile web add dsh-plugin-wallpaper-engine` 并重启宿主），首屏在注入前即识别已记住的壁纸选择，刷新后直接进入壁纸而无皮肤闪屏；不使用壁纸插件时可独立享受全部静态主题皮肤与自定义配色。
- **Live2D 与精灵图桌面宠物（[dsh-pet](https://github.com/zhu1090093659/dsh-pet)）**：桌面宠物伴侣（`@linxin666/dsh-pet`）深度跟随官方智能体会话生命周期——在空闲等待、模型思考、调用 Bash/写代码/网页检索、整理回复、庆祝完成与报告失败时自动切换 9 态动画轨道（每条轨道完整播完再切换），同时支持精灵图（spritesheet）与 Live2D 模型资产（每只宠物一份 `pet.json` 清单 + 图集或模型包，宿主自动发现并支持热切换）。支持摸头互动、喂食小鱼干（库存上限 20，随工作轮次与时间积累）、9 级亲密度羁绊成长、每只宠物独立命名、自由拖动位置持久化，以及在「设置 → Web 扩展 → 宠物」可视化预览切换（npm 包随附 4 只基础宠物，更多可从创意工坊按需下载，仓库 `assets/` 共收录 12 只）。
- **多会话状态气泡、碎碎念与宠物扩展生态**：桌面宠物为宿主全局挂件，多个活跃顶层会话各自拥有状态气泡——默认聚焦当前 GUI 会话，其余会话收进右上角 `+N` 角标，悬停或点按即可展开列表并点击气泡跳转到对应会话（子代理活动由其发起会话体现）。流式输出期间宠物会偶发「碎碎念」内心独白：由思考、写回复、工具族类别以及结构化结果（测试通过/工具失败/回合完成）触发，绝不读取模型输出原文。支持 `voice.json` 语音包三层覆盖（宠物自带 > 全局 `$DSH_HOME/pets/.voice.json` > 内置默认）、带 `{tool}`/`{hint}` 参数占位的工具族文案模板、状态气泡独立开关，以及供兄弟插件扩展的进程内服务（`ctx.pet.registerPanelAction` 面板动作与 `pet.announce` 公告气泡）。
- **社区 Agent 预设中心（[dsh-presets](https://github.com/zhu1090093659/dsh-presets)）**：预设中心（`@linxin666/dsh-client-ui-preset-center`）负责社区 Agent 预设的下载、声明、停用与卸载，覆盖创作、角色扮演与专业工作流等 33 个社区预设；所有预设经显式启用声明后才进入 Agent 预设注册表（声明随宿主进程存续，`dsh web` 重启后回到惰性状态需重新启用），内置组合画像展示（非安全沙箱）与哈希完整性校验。

![DeepSeek Harness 主题皮肤 — Blue Fantasy 蓝色幻想毛玻璃暗黑沉浸风格预览](docs/screenshots/17-skin-blue-fantasy-dark.png)

皮肤契约、CSS 安全规则与壁纸联动细节见 [dsh-skins 仓库](https://github.com/zhu1090093659/dsh-skins)；宠物清单格式、互动规则与第三方声明见 [dsh-pet 仓库](https://github.com/zhu1090093659/dsh-pet)。

## 快速上手

### 系统要求

- 已安装 DeepSeek Harness 且 `dsh web` 可正常启动（聚合包 `dsh-web-all` 已验证兼容基线为 DSH >= 0.3.0-rc.4；各独立插件的最低宿主版本以其 `package.json` 声明的 `dsh.engines.dsh`（兼容回退读 `engines.dsh`）为准）。
- npm 安装方式无需额外开发工具（原生依赖构建审批见下文「安装排障」）；从源码仓库构建需要 Node.js 24.x（>= 24.22.3）或 >= 26.13.1 与 pnpm 11。外部 CLI Harness 功能需本机或对应 SSH 远端已安装可调用的 CLI（Claude Code、Codex、Kimi Code、Antigravity）。

### 三步上手（npm 安装，推荐）

- **DSH Web CLI（现有浏览器服务）**：
  1. 先在 profile 的 `pnpm-workspace.yaml` 配置三项构建脚本审批（见「安装排障」），再执行 `dsh plugin --profile web add @linxin666/dsh-web-all@latest`；
  2. 彻底重启 `dsh web` 后端服务（仅刷新浏览器不够），打开「设置 → Web 扩展 → Web 插件」按需调整各插件开关与参数（皮肤、宠物、创意工坊、使用统计位于「Web 扩展」同级标签页）；
  3. 如需使用 SSH 远程面板或技能中心，到左侧边栏「插件」页打开 `dsh-web-all` 组合包详情，在其组件行列表中开启 `web-ui-ssh` 与 `web-ui-skill-explorer` 行。随后即可在新建会话页使用梁神拨杆、在输入框用 `@` 唤醒智能体，或在创意工坊挑选主题。
- **官方桌面客户端（DeepSeek Harness Desktop）**：
  1. 打开官方桌面客户端，打开左侧边栏的「插件」页面；
  2. 在插件安装框中输入 `@linxin666/dsh-web-all`（或 `@linxin666/dsh-web-all@latest`）并确认安装；
  3. 完全退出并重启客户端，即可在侧边栏与「设置 → Web 扩展」中使用各插件功能。

> 若仅需要皮肤功能，可单独安装 `@linxin666/dsh-client-ui-skin-center`。若因包管理器发布冷却门禁安装到旧版本，请参阅后文「安装排障」。

### 从 GitHub 仓库直接安装

仓库根目录声明了标准 `dsh.bundle` 装配清单，支持直接通过仓库地址安装，无需手动克隆代码与构建：

```sh
dsh plugin --profile web add github:zhu1090093659/dsh-web
# 或使用完整 git 地址：dsh plugin --profile web add git+https://github.com/zhu1090093659/dsh-web.git
```

该方式与直接从 npm 安装聚合包效果等价，二者择其一即可。请勿同时通过两种方式安装，以免出现 entry id 冲突。

### 从仓库安装（开发调试）

如需二次开发或调试插件，可按以下步骤从源码构建（要求 Node.js 24.x（>= 24.22.3）或 >= 26.13.1 与 pnpm）：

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

如果不需要安装全家桶，可用以下命令按需独立安装任意模块（全部 28 个非聚合公开包；独立安装 `dsh-ssh` 与 `dsh-skill-explorer` 时默认启用，不受聚合包默认关闭行影响；`dsh-client-ui-session-id` 未包含在聚合包中，需要会话 ID 复制面板时请单独安装）。命令中的注释仅作说明，可整行粘贴执行：

```sh
dsh plugin --profile web add @linxin666/dsh-client-ui-task-board@latest  # 任务看板（Cron 定时、父卡自治与子任务树）
dsh plugin --profile web add @linxin666/dsh-liangshen@latest    # 梁神模式（PTC 传输、按需分页与 Agent Teams）
dsh plugin --profile web add @linxin666/dsh-agents@latest       # 智能体小队（Agent Teams、CLI Harness 与 @ 唤醒）
dsh plugin --profile web add @linxin666/dsh-agents-claude-code@latest  # Claude Code CLI Harness 适配器
dsh plugin --profile web add @linxin666/dsh-agents-codex@latest  # OpenAI Codex CLI Harness 适配器
dsh plugin --profile web add @linxin666/dsh-agents-kimi-code@latest  # Kimi Code CLI Harness 适配器
dsh plugin --profile web add @linxin666/dsh-agents-antigravity@latest  # Antigravity CLI Harness 适配器
dsh plugin --profile web add @linxin666/dsh-client-ui-browser-view@latest  # 实时浏览器视图（CDP 投屏与 16 项工具）
dsh plugin --profile web add @linxin666/dsh-remote-bridge@latest  # 手机 App 远程访问（协议 v1 桥接）
dsh plugin --profile web add @linxin666/dsh-ssh@latest          # SSH 远程连接与多设备原生会话镜像
dsh plugin --profile web add @linxin666/dsh-usage@latest        # 使用统计与 Token 银行
dsh plugin --profile web add @linxin666/dsh-client-ui-task-board-github@latest  # 任务看板 GitHub Issues 同步扩展
dsh plugin --profile web add @linxin666/dsh-client-ui-task-board-team@latest  # 任务看板云端团队协作扩展
dsh plugin --profile web add @linxin666/dsh-task-board-remote@latest  # 任务看板手机远端面扩展
dsh plugin --profile web add @linxin666/dsh-client-ui-task-board-ssh@latest  # 任务看板 SSH 远端执行扩展
dsh plugin --profile web add @linxin666/dsh-session-archive@latest  # 会话归档与生命周期管理
dsh plugin --profile web add @linxin666/dsh-client-ui-skill-explorer@latest  # 技能中心（Skill 导入与管理）
dsh plugin --profile web add @linxin666/dsh-client-ui-diagrams@latest  # Mermaid 图示原地渲染
dsh plugin --profile web add @linxin666/dsh-win-bash@latest     # Windows 常驻私有 Bash
dsh plugin --profile web add @linxin666/dsh-i18n@latest         # 俄语语言包（ru 字典）
dsh plugin --profile web add @linxin666/dsh-client-ui-session-id@latest  # 会话 ID 检索与一键复制（独立可选）
dsh plugin --profile web add @linxin666/dsh-client-ui-market@latest  # 创意工坊客户端
dsh plugin --profile web add @linxin666/dsh-client-ui-plugin-manager@latest  # 插件增强（更新门禁与内置开关）
dsh plugin --profile web add @linxin666/dsh-client-ui-web-ui-settings@latest  # Web 扩展综合设置面板
dsh plugin --profile web add @linxin666/dsh-client-ui-skin-center@latest  # 皮肤中心
dsh plugin --profile web add @linxin666/dsh-pet@latest          # 桌面宠物伴侣
dsh plugin --profile web add @linxin666/dsh-client-ui-preset-center@latest  # 预设中心
dsh plugin --profile web add @linxin666/dsh-client-ui-community-plugins@latest  # 社区插件索引数据源
```

<details>
<summary><strong>全部 npm 包一览</strong></summary>

所有家族插件均以 `@linxin666/dsh-*` 命名空间公开发布于 npm：本仓 `packages/` 下 25 个包（24 个功能/插件包 + 聚合包 `dsh-web-all`，其中 23 个兄弟包被聚合包依赖）加 4 个独立卫星仓包，共 29 个包：

| npm 包名 | 文档入口 | 功能说明 |
| --- | --- | --- |
| [@linxin666/dsh-web-all](https://www.npmjs.com/package/@linxin666/dsh-web-all) | [README](packages/dsh-web-all/README.zh.md) | 全家桶聚合包：聚合 23 个仓内兄弟插件与 4 个卫星仓包（含皮肤、宠物、预设与社区索引），SSH 与技能中心按需按行开启，内置 compat 兼容层 |
| [@linxin666/dsh-client-ui-task-board](https://www.npmjs.com/package/@linxin666/dsh-client-ui-task-board) | [README](packages/dsh-task-board/README.zh.md) | 任务看板：Host 权威 Schema v7 五列账本、1–3 层子任务父卡自治派发、标签执行提示、多模态附件与 Cron/单次定时及防休眠保护 |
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

安装后彻底重启 `dsh web` 服务（桌面客户端需完全退出后重开），侧边栏出现对应功能入口或「设置」中出现「Web 扩展」分区即代表加载成功；也可执行 `dsh --profile web --dump-config` 检查配置层挂载状态。若 SSH 或技能中心未出现，请先在左侧边栏「插件」页的 `dsh-web-all` 行列表中检查对应行是否处于启用状态。

卸载聚合包：执行 `dsh plugin --profile web remove @linxin666/dsh-web-all`，完成后重启 `dsh web` 即可卸载聚合层；单独安装过的子包如有残留可按同样命令移除对应包名。

技术实现细节与挂载原理解析见 [docs/plugins.md](docs/plugins.md) 与 [架构总览](docs/architecture.md)。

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
| DSH 版本 | 聚合包 `dsh-web-all` 最低要求 DSH >= 0.3.0-rc.4；独立插件遵循各自声明的 `dsh.engines.dsh` 范围（插件管理器按此门控更新） |
| 操作系统 | macOS（Apple Silicon M 系列与 Intel）、Windows 10/11（含 WSL2；`dsh-win-bash` 面向 Windows x64）、Linux（Ubuntu、Debian、Fedora、Arch、CentOS 等） |
| 浏览器与移动设备 | 桌面浏览器（Chrome、Edge、Safari、Firefox，实时浏览器视图基于 Chromium CDP）；原生手机 App（iOS App 内测中，协议 v1 接入）；移动浏览器访问由官方 Remote Connection 提供 |
| SSH 远端环境要求 | 多设备远程项目聚合要求远端具备 POSIX `/bin/sh`、可用 `node`（位于 PATH 或 nvm/fnm/volta/Homebrew 常见路径）以及 JSONL 会话日志（`session.v*.jsonl` / `.jsonl.zstd`）；多设备项目聚合暂不支持仅 SQLite（`sessions.sqlite`）存储的远端或 Windows OpenSSH 远端 |
| 网络连接架构 | 本机环回（127.0.0.1）、局域网互联（LAN）、远程桥公网中继（默认开启）、Cloudflare Tunnel / Tailscale / FRP / Nginx 反向代理（非回环反向代理访问需宿主 `--trusted-host` 与官方 connection 准入） |
| 模型与外部 CLI 生态 | DeepSeek 官方（V4.1 系列、`deepseek-flash` 等）与 Anthropic Claude、OpenAI / Codex、Google Gemini、Kimi (Moonshot)、GLM 智谱、MiniMax、Ollama、SiliconFlow、OpenRouter、ZenMux 等；外部 CLI Harness 支持 Claude Code、Codex、Kimi Code、Antigravity |
| 运行时依赖 | npm 安装无需全局构建环境；源码编译需 Node.js 24.x（>= 24.22.3）或 >= 26.13.1、pnpm 11 与 Cordis ~4.2.1 |

## 常见问题

<details>
<summary><strong>安装重启后，侧边栏未显示插件入口怎么办？</strong></summary>

请首先确认插件安装到了目标 profile（`dsh web` 命令需带 `--profile web`）并通过 `dsh --profile web --dump-config` 验证挂载层。仅刷新网页无法加载新的后端模块，必须彻底重启 `dsh web` 进程或完全退出并重开桌面客户端。若聚合包已挂载但缺少 SSH 或技能中心，请到左侧边栏「插件」页的 `dsh-web-all` 行列表中确认对应行已开启。官方桌面客户端的 `desktop` profile 由应用内插件页专管，官方 CLI 会直接拒绝外部 `dsh plugin --profile desktop` 写入，因此桌面端请在左侧边栏「插件」页内完成安装。

</details>

<details>
<summary><strong>为什么安装全家桶后找不到「SSH」或「技能中心」入口？</strong></summary>

这是聚合包有意的按需默认策略：为保持新装环境的默认侧栏与后台负载精简，聚合清单 `aggregate.yml` 中的 `inactive` 列表将 `web-ui-ssh`（SSH 远程运维）与 `web-ui-skill-explorer`（技能中心）出厂标记为关闭，未开启前不会加载。在左侧边栏「插件」页打开 `dsh-web-all` 组合包详情，在其组件行列表中打开对应行开关（写入用户层 `disabled: false` 覆盖）；也可切到「内置插件」页签，点击「显示已归属组合包的行」展开归属行后按行 id 搜索开启。通过独立命令安装 `@linxin666/dsh-ssh` 或 `@linxin666/dsh-client-ui-skill-explorer` 则不受此默认关闭影响。另外，会话 ID 辅助（`dsh-client-ui-session-id`）是独立可选包，未包含在聚合包内。

</details>

<details>
<summary><strong>关闭浏览器或电脑休眠后，定时任务还会继续执行吗？</strong></summary>

任务调度完全由 `dsh web` 后端宿主进程驱动，关闭浏览器标签页不影响触发与执行。若宿主进程退出、系统关机或整机进入睡眠，离线期间错过的触发点会按跳过策略处理而不回填补跑，仍在运行的上一轮也不会被重复叠加；需要恢复运行时重开宿主即可。若希望允许显示器息屏的同时阻止整机空闲休眠，可在任务看板设置中开启跨平台「电源保护」（默认关闭，无法阻止手动合盖休眠或断电）。

</details>

<details>
<summary><strong>如何通过手机 App 远程访问 DeepSeek Harness？必须在同一 Wi-Fi 下吗？</strong></summary>

不需要处于同一 Wi-Fi。手机原生 App 通过 `dsh-remote-bridge` 的协议 v1 WebSocket（`/ios/v1`）接入，公网中继默认开启：在电脑端点击侧栏底部圆形配对图标，或打开「设置 → 远程连接」中的配对卡，用手机 App 扫描 30 秒有效的一次性二维码，经 P-256 挑战应答换取设备令牌后即可远程对话、审批权限、分叉会话、使用斜杠指令与 Skill、运行小队成员、同步任务看板（`board.v1`）并查看 Token 用量；支持 APNs 推送与实时活动。也可在插件设置中改用 Cloudflare 隧道或开启局域网直连。若要在手机浏览器里打开完整 Web GUI，请使用 DSH 官方 Remote Connection。

</details>

<details>
<summary><strong>梁神模式如何降低 Token 消耗并加速长程编程任务？</strong></summary>

梁神模式（`dsh-liangshen`）通过三层机制压低开销：一是 `minimal-prompt` 白名单过滤，只放行精简 Persona、计划/团队策略、PTC SDK 说明与按需 MCP 摘要（默认 `dispatcher` 开启时会附加调度者规则，可在设置中关闭以获得更小的静态系统提示词）；二是默认 `presentation: "ptc"` 把工具 wire 收拢为单个 `run_code`，让模型在程序内用 `Promise.all` 并发读取并过滤聚合结果；三是 `pagedToolPatterns` 按需分页把高扇出 MCP 与插件工具族同时从 wire 和生成的 SDK 中扣留，只在 `tool_activate` 后按需进入上下文（LRU 上限 3 个），可选 `idleReclaimSteps` 也只在激活或压缩边界回收，不额外打穿前缀缓存。同时 `fact_register` 把关键约束投射在最新消息附近，减少长会话遗忘与重复试错。

</details>

<details>
<summary><strong>梁神模式与官方 Agent Teams 是什么关系？</strong></summary>

梁神模式直接复用宿主官方 `agentTeams` 运行时，不重写团队服务：选中梁神模式（或从其他预设切入）时，插件会为没有团队选择的根会话自动开启官方 Team 模式（`team/mode`）并保留 `team:policy` 协作指引段，模型菜单中的「智能体团队协作」会同步显示为开启。团队共享任务工具 `team_task_*` 放在 `team` 分页命名空间，经 `tool_activate({ namespace: "team" })` 激活即可使用。用户在空白会话切走梁神时，若 Team 模式是由插件开启且之后未被用户改动，插件会将其还原为关闭；已恢复会话中记录的关闭与用户手动修改都会保留。

</details>

<details>
<summary><strong>如何在对话中快速唤醒小队成员或 Claude Code、Codex 等外部 CLI？</strong></summary>

有两种直接方式：一是在 DSH 会话输入框输入 `@`，在「智能体」分组里选择小队成员或已启用的 Harness 配置，生成 `@名称` 芯片后输入任务并回车——DSH 成员会新建并打开专属会话，Harness 会在当前会话弹出悬浮实时面板展示记录并支持追问与取消；二是在开启了 Team 模式的根会话中让主 Agent 调用 `agents_delegate({ target, prompt })`，target 支持成员名、`<小队> / <成员>` 句柄或 `harness:<id>`，Host 会自动施加成员预设、模型钉住与完整简报，无需手动抄写。外部 CLI 也可以绑定为整队的 Lead（`leadHarness`）。

</details>

<details>
<summary><strong>外部 CLI Harness 的权限审批机制是怎样的？</strong></summary>

每份 Harness 配置的 `permissions` 可选 `auto`（默认）或 `manual`，可在侧边栏「智能体 → Harness」面板中修改。`auto` 面向无人值守场景自动应答权限请求（ACP 优先选择一次性 `allow_once`，遇到含义模糊的多个同类选项会停下等待人工；Claude 以跳过权限提示参数启动，Codex 以非交互批准策略启动）。`manual` 面向人工把关场景，将权限请求以 `waiting-permission` 状态挂起并推送到工具卡片、会话活动面板等实时 UI，逐个选择批准或拒绝（Claude 走 stdio 权限提示协议并启用默认权限模式，Codex 启用 `on-request` 审批与 `workspace-write` 沙箱）。Claude Code、Codex 与 Antigravity 适配器的一次性回退路径会拒绝 `manual` 配置而不是绕过权限。

</details>

<details>
<summary><strong>实时浏览器视图能否直接操作我本机已登录的 Chrome / Edge？Cookie 会被复制吗？</strong></summary>

支持，且不会复制 Cookie。默认隔离模式下 `dsh-browser-view` 使用一次性 profile 的隔离 Chromium，每个 DSH 会话拥有独立的 CDP browser context；开启 `realBrowserEnabled` 后可通过本机回环 CDP（默认 `http://127.0.0.1:9222`）接管以非默认 `--user-data-dir` 启动的真实 Chrome 或 Edge，所有点击、输入与截图都直接在该浏览器进程内完成，绝不读取、导出或复制 Cookie 数据库。16 项工具覆盖快照差异比对、查找等待、控制台与网络请求详情及无损区域截图。

</details>

<details>
<summary><strong>远程 SSH 会话与本地会话体验一致吗？支持发图片和侧边对话吗？</strong></summary>

支持高度一致的原生体验。远端满足聚合前提（POSIX `/bin/sh`、`node` 与 JSONL 日志）且可连接时，`dsh-ssh` 会把远端父会话与子智能体日志镜像成本机 live Session，直接用本机原生对话、会话面板（环境、子智能体、后台任务、用量）与子智能体线程渲染；远端宿主在线时由远端自己的会话控制器执行，支持排队发送与 `Cmd/Ctrl+Enter` 插话。粘贴图片（单张 ≤15 MB，最多 6 张、合计 ≤30 MB）与侧边对话在回退视图发送，回退视图同样支持 `/` 调用远端 Skill、图片灯箱、按轮折叠过程与失败草稿保留。远程右侧边栏还提供远程文件预览/编辑（限会话目录内、≤1 MB）、只读 Git 状态/差异与待办查看。

</details>

<details>
<summary><strong>Wallpaper Engine 动态壁纸如何安装？和皮肤中心冲突吗？</strong></summary>

动态壁纸由专用社区插件「壁纸引擎」（`dsh-plugin-wallpaper-engine`）提供：在创意工坊（设置「Web 扩展 → 创意工坊」或访问 dsh-market.com）的社区插件分类中找到「壁纸引擎」并按其安装说明安装即可。它支持将本机 Wallpaper Engine 的 Scene/Web 壁纸（内置 WebWallGL 实时渲染）与 Video 壁纸渲染在聊天界面后方，并提供液态玻璃与「主题随壁纸」。壁纸渲染期间两者交接舞台而非同时绘制：皮肤中心让当前皮肤整体停画并记住选择，壁纸停止后自动恢复；期间主动「试穿」或「应用」皮肤会先让该次皮肤上妆并让壁纸插件让路。皮肤卡片提示条支持一键安装壁纸插件。不安装壁纸插件时，全部静态主题皮肤、自定义配色与毛玻璃设置都可独立正常使用。

</details>

<details>
<summary><strong>试穿主题皮肤后如何还原？能否只安装单个插件或单独皮肤？</strong></summary>

皮肤中心支持免落盘试穿：点击试穿即刻生效，关闭试穿或退出面板即恢复已应用的主题，只有点击「应用」才会写入持久化配置，刷新页面也只会加载已应用皮肤。如果不需要全家桶，可单独安装 `@linxin666/dsh-client-ui-skin-center` 或任意功能包。聚合包内置行使用 `web-ui-` 前缀，行内直接挂载对应真实 npm 包，停用聚合包中的某一行也不会影响另行独立安装的同名插件（双挂载保护下独立安装优先）。

</details>

<details>
<summary><strong>如何监控 DeepSeek 及其他大模型的 Token 消耗与余额？</strong></summary>

安装 `dsh-usage` 后，在「设置 → Web 扩展 → 使用统计」查看按日汇总的输入/输出/缓存读写 Token、近 30 天按提供方与模型拆分的 Token 用量条形图与历史日期回溯；DeepSeek 官方通道自动按工作日高峰时段、周末与中国法定节假日空闲规则估算费用。侧栏「设置」行上方的速览卡实时显示今日消费估算、峰谷标记与余额（可折叠为一行）。「个人套餐」页签追踪 Kimi、GLM、MiniMax、OpenCode Go、Codex / ChatGPT 等套餐额度与重置时间，「Token 银行」页签按每 100 万 tokens 铸造一枚可保存分享的「鲸元券」。

</details>

<details>
<summary><strong>如何安全地批量更新插件并避免版本不兼容？</strong></summary>

全家桶内置的插件增强（`dsh-plugin-manager`）在官方「插件」页提供批量更新工具条：一键检查所有已装第三方插件的最新版本（`@deepseek-ai/` 官方包保持不动），读取新版本声明的最低 DSH 版本并与当前宿主做 `semver` 比对，不满足要求时禁用更新按钮。更新安装会先做配置组合预检并在失败时自动回滚，也支持对某个版本选择「忽略此版本」。更新完成后点击「立即重启」生效。安装全新聚合包时若遇到构建审批或 pnpm 发布冷却问题，请按「安装排障」配置 `pnpm-workspace.yaml`。

</details>

## 已知限制

- **任务看板调度与离线边界**：任务看板由后端 Host 进程统一调度，关闭前端标签页不影响执行；但若宿主进程退出、操作系统关机或整机进入深度睡眠，离线期间的触发点会跳过而不补跑。电源保护仅阻止系统闲置睡眠，无法阻止用户主动合盖、手动休眠或电源切断。带未完成子任务的父卡自治派发依赖 `liangshen` 预设与兼容的子代理运行时。详见 [dsh-task-board README](packages/dsh-task-board/README.zh.md)。
- **SSH 凭据、钥匙串与远程命令风险**：SSH 密码、密钥口令与导入的私钥正文经 AES-256-GCM 加密保存，但加解密依赖操作系统钥匙串——钥匙串不可用或锁定时，涉及凭据的读写会明确失败（不含凭据的主机清单读取仍可用）。`ssh_exec` / `ssh_cluster` 返回远端原始输出不做脱敏（如 `env` 可能带出远端环境变量中的密钥），断线自动重连（最多 3 次）可能重发非幂等命令；`proxyCommand` 会以 DSH 宿主进程权限执行用户配置的 shell 命令；SFTP 暂不支持整目录下载（仅逐文件）与断点续传。详见 [dsh-ssh README](packages/dsh-ssh/README.zh.md)。
- **SSH 多设备聚合与原生镜像前提**：多设备远程项目聚合要求远端具备 POSIX `/bin/sh`、`node` 与 JSONL 会话日志，暂不支持仅 SQLite（`sessions.sqlite`）存储的远端或 Windows OpenSSH 远端。原生会话镜像每 2 秒轮询追加事件，镜像输入框直接发送图片与无宿主桥时的远端子会话续聊会回退到自绘回退视图处理；镜像会话以远端会话 id 持久保存在本机存储中（默认在官方侧栏隐藏）。
- **CLI Harness 生命周期与委派权限**：外部 CLI 需用户自行安装并保证版本兼容；每个持久会话对应独立 CLI 进程，最多同时存活 16 个，空闲/待审批 30 分钟关闭，CLI 进程退出后不提供协议级会话恢复。通过 `agents_delegate` 委派的 DSH teammate 权限继承父会话（成员定义中的权限钉住只作用于独立点播的成员会话），Harness 委派目标是外部一次性运行，不支持 `send_message` 追加消息或认领 Team 任务（持久 Harness 会话可在其工具卡片/活动面板中追问）。`auto` 审批模式具有较高自主操作权限，敏感环境建议使用 `manual`。
- **手机远程网络时延与设备管理**：手机 App 流式交互经公网中继或隧道转发，广域网往返时延叠加在每次更新上；固定域名中继比裸快速隧道多一跳。已配对设备名册在宿主进程启动时读取一次，吊销设备令牌需更新名册后重启 `dsh web` 生效；iOS App 目前处于内测阶段。
- **会话归档不可逆与存储边界**：物理删除会话不可恢复，且不会回收 `$DSH_HOME/attachments` 下的共享内容寻址附件（可能被其他会话引用）；由官方 SQLite（`.segments/sessions.sqlite`）托管的会话会被拒绝物理删除。历史已归档但未记录归档时间的会话默认不参与自动清理。详见 [dsh-session-archive README](packages/dsh-session-archive/README.zh.md)。
- **环境与构建前提**：从源码构建全仓需要 Node.js 24.x（>= 24.22.3）或 >= 26.13.1 与 pnpm 11，直接从 npm 安装不受源码构建工具链限制；聚合包要求宿主 DSH >= 0.3.0-rc.4。插件版本更新写入后需重启 `dsh web` 或桌面客户端才能在运行进程生效；插件设置中的多数开关支持热更新，具体以各包 README 说明为准。

## 社区

欢迎加入社区与开发者及其他用户交流使用技巧、分享小队配置与预设、反馈缺陷或提出新功能建议。

扫描下方二维码加入「DSH Web 用户与开发者交流群」：

<img src="docs/community-center.jpg" alt="DeepSeek Harness (DSH) Web 插件生态用户与开发者交流群二维码" width="240">

也可以加入 [Discord 社区](https://discord.gg/JdKTTdpUH) 讨论（含 iOS App 内测动态），或前往 [GitHub Issues](https://github.com/zhu1090093659/dsh-web/issues) 提交缺陷报告与功能需求、[GitHub Releases](https://github.com/zhu1090093659/dsh-web/releases) 查看各版本发布说明与升级须知。

### 关键词索引（Keywords & Topics）

`DeepSeek Harness` · `DSH` · `dsh-web` · `DeepSeek Web GUI` · `DeepSeek 插件` · `DeepSeek 桌面客户端` · `DeepSeek-V4.1` · `DeepSeek-V4.1-Flash` · `deepseek-flash` · `任务看板` · `Cron 定时任务` · `无人值守自动化` · `GitHub Issue 自动修复` · `Agent Teams` · `多智能体协作` · `智能体小队` · `CLI Harness` · `Claude Code` · `OpenAI Codex` · `Kimi Code` · `Antigravity` · `@ 唤醒智能体` · `梁神模式` · `PTC 程序化工具调用` · `PTC` · `run_code` · `按需工具分页` · `实时浏览器视图` · `CDP 浏览器自动化` · `Chrome DevTools Protocol` · `网页自动化` · `手机远程控制` · `iOS App 远程` · `远程审批` · `APNs 推送` · `Web SSH 终端` · `SSH 多设备项目` · `原生会话镜像` · `SFTP` · `Linux 集群运维` · `Token 用量统计` · `DeepSeek API 费用` · `DeepSeek 余额查询` · `峰谷计费` · `Token 银行` · `编程套餐额度` · `会话归档` · `会话标题与 ID 搜索` · `Skill 技能中心` · `Agent Skills 管理` · `Skill 批量导入` · `Mermaid 图示` · `Windows Bash` · `MinGit` · `俄语本地化` · `主题皮肤` · `毛玻璃主题` · `Wallpaper Engine` · `动态壁纸` · `Live2D 桌面宠物` · `DeepSeek 桌面宠物` · `Agent 预设中心` · `Agent 预设` · `MCP` · `AI 智能体工作台` · `AI 编程助手`

### 友情链接

- [LINUX DO](https://linux.do) — 有理想的技术社区。
- [dshfind](https://dshfind.com) — 面向 DeepSeek Harness 的学习与分享社区，聚合论文精读、插件超市与用户排名。

## 商务合作

欢迎各类技术交流、生态集成、定制开发与商业合作。如有合作意向，欢迎通过邮件联系我们：[chunlinzhu666@gmail.com](mailto:chunlinzhu666@gmail.com)。

## 参与贡献

欢迎提交插件改进、缺陷修复、文档完善以及新的皮肤、宠物与社区预设：

- 提交代码前请查阅 [CONTRIBUTING.md](CONTRIBUTING.md) 与根目录 [AGENTS.md](AGENTS.md)；仓库以 `dev` 为集成分支，仅通过官方 Cordis bundle 与 profile 机制挂载插件，严禁修改或侵入 DSH 官方源码 checkout；
- 提交信息遵循 Conventional Commits 规范（例如 `fix(task-board): resolve state sync issue`）；代码、注释、文档、UI 文案与 commit 信息全仓零 emoji；
- 涉及插件包 README 的修改必须同步维护英文 `README.md`、中文 `README.zh.md` 与配对记录 `README.i18n.yaml`（规则见 [docs/i18n.md](docs/i18n.md)），更新后运行 `pnpm docs:write-pair <包目录名>` 重录哈希；用户可见 UI 变更请附带验证证据或截图；
- 新建插件使用标准脚手架 `node scripts/dsh-plugin-new <name>`；新建皮肤请在 [dsh-skins](https://github.com/zhu1090093659/dsh-skins) 仓运行 `node scripts/dsh-skin-new.cjs <id>`；社区插件索引投稿请查阅 [dsh-community-plugins](https://github.com/zhu1090093659/dsh-community-plugins) 的贡献规范；
- 提交前请运行完整本地质量门禁：`pnpm typecheck && pnpm lint && pnpm test && pnpm test:standards && pnpm docs:check && pnpm i18n:check && pnpm emoji:check`（涉及聚合或市场改动时补跑 `pnpm aggregate:check` / `pnpm market:check`）；完整开发流程见 [docs/development.md](docs/development.md)。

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
- **社区插件索引** — 298 项外部插件索引，来源、npm 包名与版权由各插件作者声明，登记于 [community.json](https://github.com/zhu1090093659/dsh-community-plugins/blob/main/community.json)，可在「设置 → 创意工坊」与 dsh-market.com 查看；聚合包不内置任何外部第三方插件 npm 依赖。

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
