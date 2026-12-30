# Agent Note: win_bash 终端工具卡片

Status: implemented

## Problem

纯 Host 的 `dsh-win-bash` 包原先只暴露 `win_bash` 命令执行能力，没有客户端呈现。DSH Web 按线路工具名通过 `tool.call.toolview` 的 keyed 注册分派，内置映射只认 `bash`、`pwsh` 等官方 shell 名称，且该渲染器不消费 `presentCall`。因此调用退化为通用闪光图标行，丢失命令标题、终端图标和可展开输出，尽管工具本身已经携带命令、stdout、stderr 与退出码。

## Decision

`packages/dsh-win-bash/src/client/` 是由 `dsh.client` 声明的最小浏览器半区，只负责展示。它为线路工具名 `win_bash` 注册唯一的 keyed `tool.call.toolview` 条目，并绑定现有 `win-bash` 语言命名空间。`WinBashToolView` 读取官方阶段数据、准备阶段的可延迟参数、开始阶段参数和结算后的文本内容，再用官方 `DisclosureRow`、`IconTerminalOutlineRegular` 与 `TerminalBlock` 渲染。折叠行标题为「运行命令」（`run_in_background` 调用为「运行命令 · 后台任务」），摘要显示命令；展开后显示命令、运行状态、解析出的退出码以及 stdout/stderr。非零退出和结算后错误结果采用错误态，后台启动保留终端组件的后台呈现。

解析刻意只服务展示且保持防御性：准备阶段的参数可能尚不完整，参数缺失或格式异常绝不抛错，未知结果布局退化为纯文本。执行、命令准备、持久 shell、后台任务登记、载荷完整性、会话策略与 `replacePwsh` 仍完全留在宿主半区。客户端只以值导入平台种子表中的官方 UI 原语，不以值导入 `@deepseek-ai/dsh-client-ui-tool` 或其它非平台包。

包清单新增 `./client` 导出与 `lib/client.js` 构建产物，声明 locale、renderer、slots 与 primitives 客户端注入，并加入 `react`/`react-dom` peer 依赖。包内 zh/en 键同步镜像到集中式 ru 字典并登记进国际化审计清单。

## Alternatives considered

- 依赖已有 `presentCall` 元数据或修改上游内置工具映射。否决：官方客户端对该渲染器不消费 `presentCall`，而修改上游不在本仓库范围内；插件自有的 keyed 视图无需把 `win_bash` 伪装成官方名称，就能在受支持的宿主线上工作。
- 保留通用兜底行。否决：它让 Windows 最频繁的命令路径失去命令标题、终端交互提示、退出状态与可读输出，这正是 #2169 报告的问题。
- 复用 `dsh-client-ui-tool` 中私有的 `BashRow` 实现。否决：它不是公开导出，所属包不在客户端平台种子表中，以值导入会突破浏览器 bundle 纯度边界。公开原语 `DisclosureRow` 与 `TerminalBlock` 已提供共享视觉契约。
- 让浏览器半区参与执行或后台控制。否决：该 Issue 只要求展示层对齐；宿主工具的独立命令生命周期是安全与可用性边界，不能因此获得第二套权限。

## Consequences

- Windows 会话中的前台与后台 `win_bash` 调用现在都有紧凑的「运行命令」行和可展开终端卡片，包括经替换 `pwsh` 后的工具面发出的调用。
- 包新增客户端 bundle 与 React peer 依赖，但客户端失败只影响呈现；命令是否执行或拒绝仍由宿主工具决定。
- `win_bash` 卡片不轮询后台任务也不提供交互控制：调用结算后的结果文本仍可查看，实时任务管理继续由现有 job 工具承担。

## Testing

- `packages/dsh-win-bash/tests/client-tool-view.spec.tsx` 钉住以线路名 `win_bash` 与包语言命名空间进行 keyed 注册、运行中命令展示与展开、结算后的 stdout/stderr 加退出码状态、后台标题保留以及线路参数不变。
- 既有宿主测试继续覆盖命令执行、截断、持久 shell 生命周期、后台任务、载荷完整性、受限会话拒绝与 pwsh 回退；客户端改动不触碰这些路径。
