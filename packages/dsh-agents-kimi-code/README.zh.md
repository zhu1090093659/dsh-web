# @linxin666/dsh-agents-kimi-code

[English](README.md) | 中文

面向 DeepSeek Harness 的纯宿主 cordis bundle 插件：把 Kimi Code CLI 适配器注册进 dsh-agents 的 agentsHarness 服务。安装插件后即可在 agents 面板里选择 `kimi-code` 适配器，所有 harness profile 均在 dsh-agents 拥有的 agents 面板中配置。

## 是什么

- 当 dsh-agents 运行时，把 `kimi-code` 适配器注册进 `agentsHarness` 服务；本插件没有浏览器半区、没有设置卡，也不注册 HTTP 路由。
- 声明 `acp` 持久流式协议：启动 `kimi acp` 并在末尾原样追加 profile 的 args；dsh-agents 经 stdio 驱动一个 ACP 会话，会话流式输出进度并接受后续消息。提示词与模型选择都走 ACP，驱动把 profile 的模型与 `reasoningEffort` 通过 ACP 会话配置项应用、把 `sessionMode` 作为 ACP 会话模式应用；启动参数不含 `--prompt`、`-p` 或 `--auto`。
- 保留一次性回退命令行 `kimi --prompt=<prompt> --output-format stream-json`：profile 里模型非空时追加 `--model <model>`，随后原样追加 profile 的 args。回退模式把提示词作为单个 `--prompt=<prompt>` argv 值传入，不发送标准输入；print 模式本身已使用 Kimi Code 的非交互自动权限，因此不传与 `--prompt` 冲突的 `--auto`。
- 解析一次性回退的 JSONL 事件流：`session.resume_hint` 提供 `session_id` 作为会话 ID；最后一条 role 为 assistant、内容为非空字符串且没有或只有空 `tool_calls` 的事件作为运行文本，找不到时回退到最后一个带字符串内容的 assistant 消息。非 JSON 行会被忽略。
- 一次性回退在事件流里没有 assistant 消息时，以 `the Kimi Code event stream ended without an assistant message` 失败。
- profile 的 `command`、`model`、`args`、`env`、`cwd`、`transport`、`sshHost`、`permissions` 与 `timeoutMs` 都由 dsh-agents 应用；`reasoningEffort`、`sessionMode` 与 `authMethod` 由 dsh-agents 的 ACP 驱动处理而不进入适配器 argv，`cliProfile`、`settings`、`settingsPath`、`appDataDir` 与 `agent` 被忽略。适配器绝不改动 profile。

## 安装

```sh
dsh plugin --profile web add @linxin666/dsh-agents-kimi-code@latest
```

该 bundle 插入一条名为 `dsh-agents-kimi-code` 的宿主行。同一 profile 中还必须安装并启用 dsh-agents：`agentsHarness` 服务与 agents 面板都归它所有，两行都挂载后适配器才会出现在面板的适配器列表里。

## 配置

在 agents 面板里创建 harness profile 并选择 `kimi-code` 适配器。本包不保存自己的配置；下列 profile 字段由 dsh-agents 读取并交给适配器。

- `command`：要执行的程序；留空则使用 `kimi`，首尾空白会被裁掉。
- `model`：ACP 会话里由驱动作为 ACP 会话配置项应用，一次性回退里以 `--model <model>` 传入；留空则沿用 CLI 默认模型。
- `reasoningEffort`：在 ACP 会话里由 dsh-agents 的 ACP 驱动在会话公布的档位选项上经 `session/set_config_option` 应用（未公布档位选项时非空值会让会话启动失败）；一次性回退 argv 不读取该字段，也不添加档位参数。
- `sessionMode`：在 ACP 会话里由 dsh-agents 的 ACP 驱动通过 ACP `mode` 配置项或 `session/set_mode` 作为初始会话模式应用（要求会话公布模式选择器）；一次性回退 argv 不读取该字段。
- `authMethod`：当 `session/new` 要求认证时，由 dsh-agents 的 ACP 驱动优先尝试的显式 ACP `authenticate` methodId（缺省表示在非终端类已公布方式中自动选择）；适配器 argv 不读取该字段。
- `cliProfile`：本适配器忽略该字段；不会给 `kimi` argv 添加厂商 `--profile` 参数。
- `settings`：本适配器忽略该字段；两条路径都不传给 `kimi`。
- `settingsPath`：本适配器忽略该字段；两条路径都不传给 `kimi`。
- `appDataDir`：本适配器忽略该字段；`--app-data-dir` 是 Antigravity 专有参数。
- `agent`：本适配器忽略该字段；不会给 `kimi` argv 添加 `--agent`。
- `args`：在 ACP 会话里追加在 `acp` 子命令之后，在一次性回退里追加在适配器固定参数之后，每项为一个 argv 值，不做 shell 引号处理。
- `permissions`：`auto`（缺省）由 dsh-agents 的 ACP 客户端自动应答权限请求；`manual` 在面板中呈现权限请求。
- `env` 与 `cwd`：由 dsh-agents 应用到 CLI 进程；`env` 在继承的环境变量上追加。
- `transport`、`sshHost` 与 `timeoutMs`：`local` 在本机运行，`ssh` 经 dsh-ssh 在指定主机上运行，`timeoutMs` 用于取消超时运行。

## 安全模型

ACP 权限请求遵循 profile 的 `permissions` 设置，因此每个 harness profile 都必须限定在其允许行动的工作区内。

- 默认 `auto` 模式下，dsh-agents 的 ACP 客户端自动应答权限请求：工具调用不经确认继续执行。
- `manual` 模式下，权限请求由 dsh-agents 呈现而不会被自动批准。
- 一次性回退通过 `--prompt` 使用 Kimi Code 的自动非交互权限模式。
- `ssh` 类型的 profile 经 dsh-ssh 在远端主机运行同样的协议或命令，权限模式相同。
- 本插件只拼 argv 并解析输出；不引入 shell，不注册网络路由，不保存凭据，也不提供设置入口。

## 已知限制

- 需要安装 dsh-agents 并由其提供 `agentsHarness` 服务；缺少该服务时本行空转，适配器不会注册。
- Kimi Code 必须已经安装，并能通过 profile 的 `command` 或 `PATH` 找到；本包不随包携带 CLI，也不引入运行时依赖。
- 只支持非交互运行：登录流程与斜杠命令不可用；权限提示只在 `manual` 模式下经 ACP 会话提供。
- ACP 会话里的模型选择与 `reasoningEffort` 作为 ACP 会话配置项传入而非 argv，`sessionMode` 则作为 ACP 会话模式传入；一次性回退只传 `--model <model>`，忽略 `reasoningEffort` 与 `sessionMode`。
- 一次性回退把提示词作为单个 `--prompt=<prompt>` argv 值传入，超大提示词受操作系统参数长度上限约束；dsh-agents 把 Harness 提示词限制在 32000 字符以内。
- 适配器不做 shell 引号处理；每个 `args` 项就是一个 argv 值，shell 语法不会被解释。

## 许可证

Apache-2.0.
