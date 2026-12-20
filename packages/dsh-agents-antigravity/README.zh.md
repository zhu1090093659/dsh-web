# @linxin666/dsh-agents-antigravity

[English](README.md) | 中文

面向 DeepSeek Harness 的纯宿主 cordis bundle 插件：把 Antigravity CLI 适配器注册进 dsh-agents 的 agentsHarness 服务。安装插件后即可在 agents 面板里选择 `antigravity` 适配器，所有 harness profile 均在 dsh-agents 拥有的 agents 面板中配置。

## 是什么

- 当 dsh-agents 运行时，把 `antigravity` 适配器注册进 `agentsHarness` 服务；本插件没有浏览器半区、没有设置卡，也不注册 HTTP 路由。
- 声明 `acp` 持久流式协议：依次拼接 `agy`、可选的根级 `--settings`、子命令 `acp`、可选的 `--app-data-dir` 与 `--agent`，最后原样追加 profile 的 args；dsh-agents 经 stdio 驱动一个 ACP 会话，会话流式输出进度并接受后续消息。提示词、模型选择与思考档位都走 ACP 并由驱动通过会话配置项应用，因此启动参数不含 `--prompt`、`-p`、`--model` 或 `--effort`。当 `settings` 与非空 `settingsPath` 都未设置时，`acp` 紧接命令位于 `argv[1]`，让检查 `user_args[0] === "acp"` 的包装脚本正常工作。
- 为 `auto` 配置保留一次性回退命令行 `agy --prompt=<prompt> --output-format json --dangerously-skip-permissions`：按该顺序追加非空的 `--settings`、`--app-data-dir`、`--model`、`--effort` 与 `--agent` 参数，随后原样追加 profile 的 args。回退模式把提示词作为单个 `--prompt=<prompt>` argv 值传入，不发送标准输入。`manual` 配置在进程启动前直接拒绝，因为一次性路径无法询问权限。
- 解析一次性回退的 JSON 结果信封：`status` 为 `SUCCESS`，或没有 status 且没有 error 时，返回 `ok` 与 `response` 文本；存在 `conversation_id` 时作为会话 ID 上报。
- 一次性回退在 status 不是 `SUCCESS` 时，以信封的 `error` 失败；没有 error 字段时以 `Antigravity reported status "<status>"` 失败。不是 JSON 信封的输出会以 stderr 首行或固定文案失败。
- profile 的 `command`、`model`、`reasoningEffort`、`agent`、`settings`、`settingsPath`、`appDataDir`、`args`、`env`、`cwd`、`transport`、`sshHost`、`permissions` 与 `timeoutMs` 都由 dsh-agents 应用，`sessionMode` 与 `authMethod` 由 dsh-agents 的 ACP 驱动经 ACP 应用；适配器绝不改动 profile，并忽略 `cliProfile`。

## 安装

```sh
dsh plugin --profile web add @linxin666/dsh-agents-antigravity@latest
```

该 bundle 插入一条名为 `dsh-agents-antigravity` 的宿主行。同一 profile 中还必须安装并启用 dsh-agents：`agentsHarness` 服务与 agents 面板都归它所有，两行都挂载后适配器才会出现在面板的适配器列表里。

## 配置

在 agents 面板里创建 harness profile 并选择 `antigravity` 适配器。本包不保存自己的配置；下列 profile 字段由 dsh-agents 读取并交给适配器。

- `command`：要执行的程序；留空则使用 `agy`，首尾空白会被裁掉。
- `model`：ACP 会话里由驱动作为 ACP 会话配置项应用，一次性回退里以 `--model <model>` 传入；留空则沿用 CLI 默认模型。
- `reasoningEffort`：去空白后非空时，在一次性回退里以 `--effort <level>` 传入；在 ACP 会话里由 dsh-agents 的 ACP 驱动在会话公布的档位选项上经 `session/set_config_option` 应用，因为 `agy acp` 子命令拒绝 `--effort`；若会话未公布档位选项，非空值会让会话启动失败。
- `agent`：去空白后非空时在两条路径都以 `--agent <name>` 传入：一次性回退里排在 `--effort` 之后，ACP 启动里排在 `acp` 之后（`agy acp` 接受 `--agent`）。
- `settings`：JSON 对象，序列化为 `--settings <json>`；一次性回退里跟在固定参数之后，ACP 会话里作为根级 `agy` 参数放在 `acp` 前面，因为 `agy acp` 子命令拒绝 `--settings`。优先级高于 `settingsPath`。
- `settingsPath`：仅在 `settings` 不是对象时生效；去空白后非空的文件路径以 `--settings <path>` 传在与内联 `settings` 相同的位置。
- `appDataDir`：去空白后非空时在两条路径都以 `--app-data-dir <dir>` 传入，用于隔离登录、设置与状态目录；ACP 会话里放在 `acp` 之后，该子命令接受此参数。
- `sessionMode`：在 ACP 会话里由 dsh-agents 的 ACP 驱动通过 ACP `mode` 配置项或 `session/set_mode` 作为初始会话模式应用；要求会话公布模式选择器，且不放入适配器 argv。
- `authMethod`：当 `session/new` 要求认证时，由 dsh-agents 的 ACP 驱动优先尝试的显式 ACP `authenticate` methodId；缺省表示在非终端类已公布方式中自动选择，且不放入适配器 argv。
- `cliProfile`：本适配器忽略该字段。
- `args`：在两条路径里都追加在 argv 末尾（ACP 会话里排在 `acp` 与 `--app-data-dir` / `--agent` 参数之后），每项为一个 argv 值，不做 shell 引号处理。
- `permissions`：`auto`（缺省）由 dsh-agents 的 ACP 客户端自动应答权限请求；`manual` 在面板中呈现权限请求。
- `env` 与 `cwd`：由 dsh-agents 应用到 CLI 进程；`env` 在继承的环境变量上追加。
- `transport`、`sshHost` 与 `timeoutMs`：`local` 在本机运行，`ssh` 经 dsh-ssh 在指定主机上运行，`timeoutMs` 用于取消超时运行。

## 安全模型

ACP 权限请求遵循 profile 的 `permissions` 设置，一次性回退只在 `auto` 模式下以完全权限运行并拒绝 `manual`，因此每个 harness profile 都必须限定在其允许行动的工作区内。设置 `appDataDir` 会切换 CLI 读取登录凭据、设置与状态目录的位置，而 `settings` 或 `settingsPath` 会覆盖权限规则等 CLI 设置。

- 默认 `auto` 模式下，dsh-agents 的 ACP 客户端自动应答权限请求：工具调用不经确认继续执行。
- `manual` 模式下，权限请求由 dsh-agents 呈现而不会被自动批准。
- 一次性回退只在 `auto` 模式下带 `--dangerously-skip-permissions`：Antigravity 可以不弹出确认就读写文件并执行命令；`manual` 配置在进程启动前被拒绝。
- `ssh` 类型的 profile 经 dsh-ssh 在远端主机运行同样的协议或命令，权限模式相同。
- 本插件只拼 argv 并解析输出；不引入 shell，不注册网络路由，不保存凭据，也不提供设置入口。

## 已知限制

- 需要安装 dsh-agents 并由其提供 `agentsHarness` 服务；缺少该服务时本行空转，适配器不会注册。
- Antigravity 必须已经安装，并能通过 profile 的 `command` 或 `PATH` 找到；本包不随包携带 CLI，也不引入运行时依赖。
- 只支持非交互运行：登录流程与斜杠命令不可用；权限提示只在 `manual` 模式下经 ACP 会话提供。
- ACP 会话里的模型与思考档位作为 ACP 会话配置项传入而非 argv，因为 `agy acp` 子命令拒绝 `--model` 与 `--effort`；`agy acp` 在 `acp` 之后同样拒绝 `--settings`，因此设置参数先于 `acp` 传给根级 `agy`；一次性回退只在 `auto` 模式下传 `--model <model>` 与 `--effort <level>`。
- 一次性回退把提示词作为单个 `--prompt=<prompt>` argv 值传入，超大提示词受操作系统参数长度上限约束；dsh-agents 把 Harness 提示词限制在 32000 字符以内。
- 一次性回退要求标准输出只有一个 JSON 结果信封；stdout 里混入警告或信封形状改变时会直接失败，不做猜测。

## 许可证

Apache-2.0.
