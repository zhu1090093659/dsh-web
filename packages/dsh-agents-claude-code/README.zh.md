# @linxin666/dsh-agents-claude-code

[English](README.md) | 中文

面向 DeepSeek Harness 的纯宿主 cordis bundle 插件：把 Claude Code CLI 适配器注册进 dsh-agents 的 agentsHarness 服务。安装插件后即可在 agents 面板里选择 `claude-code` 适配器，所有 harness profile 均在 dsh-agents 拥有的 agents 面板中配置。

## 是什么

- 当 dsh-agents 运行时，把 `claude-code` 适配器注册进 `agentsHarness` 服务；本插件没有浏览器半区、没有设置卡，也不注册 HTTP 路由。
- 声明 `claude-stream-json` 持久流式协议：启动 `claude -p --output-format stream-json --verbose --input-format stream-json --include-partial-messages`，按权限设置追加对应参数，再按非空配置追加 `--model`、`--effort`、`--agent` 与 `--settings` 参数，最后原样追加 profile 的 args；dsh-agents 经 stdin/stdout NDJSON 驱动同一个长驻进程，会话流式输出进度（含 partial message 事件）并接受后续消息。命令行里不会出现提示词。
- 权限参数跟随 profile 的 `permissions` 设置：缺省或 `auto` 传 `--dangerously-skip-permissions`，`manual` 传 `--permission-prompt-tool=stdio --permission-mode default`。
- 为 `auto` 配置保留一次性回退命令行 `claude -p --output-format json --dangerously-skip-permissions`：在固定参数之后按非空配置追加 `--model <model>`、`--effort <level>`、`--agent <name>` 与 `--settings <file-or-json>`，随后原样追加 profile 的 args；回退模式通过标准输入传入提示词。`manual` 配置在进程启动前直接拒绝，因为一次性路径无法询问权限。
- 解析一次性回退在 stdout 上的 JSON 结果信封：成功时返回 `ok` 与 `result` 文本，`is_error` 为 true 时返回失败并以 `result` 文本或上报的 subtype 作为错误，存在 `session_id` 时作为会话 ID 上报；不是结果信封的输出会以 stderr 首行或固定文案失败。
- profile 的 `command`、`model`、`reasoningEffort`、`agent`、`settings`、`settingsPath`、`args`、`env`、`cwd`、`transport`、`sshHost`、`permissions` 与 `timeoutMs` 都由 dsh-agents 应用；适配器绝不改动 profile，并忽略 `cliProfile`、`appDataDir`、`sessionMode` 与 `authMethod`。
- 与官方按需包（`@deepseek-ai/dsh-subagent-claude-code`）的分工：本机一次性无交互且无逐次覆写的委派可由 `dsh-agents` 桥接至官方提供方（其默认权限模式为 `dontAsk`）。本适配器继续负责持久多轮流式交互、SSH 远程执行、`manual` 人工审批以及全部定制覆写字段。

## 安装

```sh
dsh plugin --profile web add @linxin666/dsh-agents-claude-code@latest
```

该 bundle 插入一条名为 `dsh-agents-claude-code` 的宿主行。同一 profile 中还必须安装并启用 dsh-agents：`agentsHarness` 服务与 agents 面板都归它所有，两行都挂载后适配器才会出现在面板的适配器列表里。

## 配置

在 agents 面板里创建 harness profile 并选择 `claude-code` 适配器。本包不保存自己的配置；下列 profile 字段由 dsh-agents 读取并交给适配器。

- `command`：要执行的程序；留空则使用 `claude`，首尾空白会被裁掉。
- `model`：非空时在持久协议启动与一次性回退里都以 `--model <model>` 传入；留空则沿用 CLI 默认模型。
- `reasoningEffort`：去空白后非空时在持久启动与一次性回退里都以 `--effort <level>` 传入（Claude Code 档位含 `low`、`medium`、`high`、`xhigh` 与 `max`）；留空则沿用 CLI 默认档位。
- `agent`：去空白后非空时在持久启动与一次性回退里都以 `--agent <name>` 传入，用于选择 Claude Code 子代理；留空则不传该参数。
- `settings`：JSON 对象，经 `JSON.stringify` 序列化后在两条路径里以 `--settings <json>` 传入；优先级高于 `settingsPath`，且 Claude Code 给内联 `--settings` JSON 的优先级高于用户 `settings.json`。
- `settingsPath`：仅在 `settings` 不是对象时生效；去空白后非空的路径在两条路径里以 `--settings <path>` 传入。
- `cliProfile`：本适配器忽略该字段；Claude Code 路径不映射厂商 profile 参数。
- `appDataDir`：本适配器忽略该字段；只有 Antigravity 会把它映射为 `--app-data-dir`。
- `sessionMode`：本适配器忽略该字段；Claude Code 会话走 `claude-stream-json` 而非 ACP，因此不发送会话模式。
- `authMethod`：本适配器忽略该字段；`claude-stream-json` 路径不使用 ACP 认证方式选择。
- `args`：追加在适配器固定参数之后，每项为一个 argv 值，不做 shell 引号处理。
- `permissions`：`auto`（缺省）传 `--dangerously-skip-permissions`；`manual` 传 `--permission-prompt-tool=stdio --permission-mode default`，让权限请求经流式协议交给 dsh-agents 呈现。`manual` 配置会拒绝一次性回退，而不是跳过权限。
- `env` 与 `cwd`：由 dsh-agents 应用到 CLI 进程；`env` 在继承的环境变量上追加。
- `transport`、`sshHost` 与 `timeoutMs`：`local` 在本机运行，`ssh` 经 dsh-ssh 在指定主机上运行，`timeoutMs` 用于取消超时运行。

## 安全模型

权限处理由 profile 的 `permissions` 设置决定（缺省为 `auto`），因此每个 harness profile 都必须限定在其允许行动的工作区内。profile 的 `settings` 或 `settingsPath` 会原样传给 Claude Code，可能改变其钩子或权限规则，`agent` 则会选择子代理定义。

- 默认 `auto` 模式下，每次持久协议启动都带 `--dangerously-skip-permissions`：Claude Code 可以不弹出确认就读写文件并执行命令。
- `manual` 模式下，持久协议启动传 `--permission-prompt-tool=stdio --permission-mode default` 而非 `--dangerously-skip-permissions`，权限请求经协议交给 dsh-agents 呈现。
- 一次性回退只在 `auto` 模式下以无人值守、带 `--dangerously-skip-permissions` 运行；`manual` 配置在进程启动前被拒绝。`ssh` 类型的 profile 经 dsh-ssh 在远端主机运行同样的协议或命令，权限模式相同。
- 本插件只拼 argv 并解析输出；不引入 shell，不注册网络路由，不保存凭据，也不提供设置入口。

## 已知限制

- 需要安装 dsh-agents 并由其提供 `agentsHarness` 服务；缺少该服务时本行空转，适配器不会注册。
- Claude Code 必须已经安装，并能通过 profile 的 `command` 或 `PATH` 找到；本包不随包携带 CLI，也不引入运行时依赖。
- 只支持无头运行：登录流程与斜杠命令不可用；权限提示只在 `manual` 模式下经持久协议提供。
- 一次性回退要求标准输出只有一个 JSON 结果信封；stdout 里混入警告或信封形状改变时会直接失败，不做猜测。
- 适配器不做 shell 引号处理；每个 `args` 项就是一个 argv 值，shell 语法不会被解释。

## 许可证

Apache-2.0.
