# @linxin666/dsh-agents-codex

[English](README.md) | 中文

面向 DeepSeek Harness 的纯宿主 cordis bundle 插件：把 Codex CLI 适配器注册进 dsh-agents 的 agentsHarness 服务。安装插件后即可在 agents 面板里选择 `codex` 适配器，所有 harness profile 均在 dsh-agents 拥有的 agents 面板中配置。

## 是什么

- 当 dsh-agents 运行时，把 `codex` 适配器注册进 `agentsHarness` 服务；本插件没有浏览器半区、没有设置卡，也不注册 HTTP 路由。
- 声明 `codex-app-server` 持久流式协议：启动 `codex app-server` 并在末尾原样追加 profile 的 args；dsh-agents 经 stdio 驱动一个 JSON-RPC 进程，会话流式输出进度并接受后续消息。驱动通过 `thread/start` 与 `turn/start` 参数应用 profile 的 `model` 与 `reasoningEffort`，把 `cliProfile` 解析为会话级 `thread/start.config` 覆盖，并通过 `approvalPolicy` 与 sandbox 设置应用权限；启动参数里不含模型、effort、profile 或 sandbox 标志。
- 为 `auto` 配置保留一次性回退命令行 `codex exec --json --sandbox danger-full-access --skip-git-repo-check`：非空时依次追加 `--profile <cliProfile>` 与 `--model <model>`，并在 `reasoningEffort` 非空时追加 `--config` 与 JSON 加引号的 TOML `model_reasoning_effort=<level>` 值，随后原样追加 profile 的 args，并以 `-` 结尾让 Codex 从标准输入读取提示词。`manual` 配置在进程启动前直接拒绝，因为一次性路径无法询问权限。
- 解析一次性回退的 JSONL 事件流：`thread.started` 提供 `thread_id` 作为会话 ID，最后一条 item 类型为 `agent_message` 的 `item.completed` 事件作为运行文本，`turn.failed` 或 `error` 事件用 `event.message` 或 `event.error.message` 让运行失败；非 JSON 行会被忽略。
- 一次性回退在事件流里没有 agent 消息时，以 `the Codex event stream ended without an agent message` 失败。
- profile 的 `command`、`model`、`reasoningEffort`、`cliProfile`、`args`、`env`、`cwd`、`transport`、`sshHost`、`permissions` 与 `timeoutMs` 都由 dsh-agents 应用；适配器绝不改动 profile，并忽略 `settings`、`settingsPath`、`appDataDir`、`agent`、`sessionMode` 与 `authMethod`。
- 与官方按需包（`@deepseek-ai/dsh-subagent-codex`）的分工：本机一次性无交互且无逐次覆写的委派可由 `dsh-agents` 桥接至官方提供方（其默认权限模式为 `never`）。本适配器继续负责持久多轮 app-server 会话、SSH 远程执行、`manual` 人工审批以及全部定制覆写字段。

## 安装

```sh
dsh plugin --profile web add @linxin666/dsh-agents-codex@latest
```

该 bundle 插入一条名为 `dsh-agents-codex` 的宿主行。同一 profile 中还必须安装并启用 dsh-agents：`agentsHarness` 服务与 agents 面板都归它所有，两行都挂载后适配器才会出现在面板的适配器列表里。

## 配置

在 agents 面板里创建 harness profile 并选择 `codex` 适配器。本包不保存自己的配置；下列 profile 字段由 dsh-agents 读取并交给适配器。

- `command`：要执行的程序；留空则使用 `codex`，首尾空白会被裁掉。
- `model`：持久会话里由驱动作为 `thread/start` 参数应用，一次性回退里以 `--model <model>` 传入；留空则沿用 CLI 默认模型。
- `reasoningEffort`：一次性回退里去空白后非空的值以 `--config` 传 `model_reasoning_effort=<level>`，其中 `<level>` 经 `JSON.stringify` 加引号成为 TOML 字符串（如 `model_reasoning_effort="high"`）；在 app-server 会话里由宿主 Codex 驱动经 `thread/start` 的 `config.model_reasoning_effort` 字段与 `turn/start` 的 `effort` 字段传入，不进启动 argv。
- `cliProfile`：1–64 位字母、数字、`_` 或 `-`（与 Codex Profile 名字字符集一致，不含点号或路径分隔符）。一次性 `exec` 回退里非空时传 `--profile <name>`；持久 `app-server` 会话由宿主驱动读取 `<CODEX_HOME>/<cliProfile>.config.toml`（遵循 profile/env 的 `CODEX_HOME`），解析 TOML 并把嵌套表展平为点分键，连同 `model_reasoning_effort` 作为会话级 `thread/start.config` 覆盖下发（显式 Harness `model`/`reasoningEffort` 钉住优先于文件默认值），不做任何全局配置切换。文件缺失或解析失败会明确让会话启动失败；持久启动 argv 绝不带 `--profile`（`codex app-server` 拒绝该标志，且官方 `ThreadStartParams` 没有 `profile` 字段）。
- `settings`：本适配器忽略该字段；Codex 参数不映射 `--settings`。
- `settingsPath`：本适配器忽略该字段；Codex 参数不映射 `--settings`。
- `appDataDir`：本适配器忽略该字段；`--app-data-dir` 是 Antigravity 专有参数。
- `agent`：本适配器忽略该字段；不会给 Codex argv 添加 `--agent`。
- `sessionMode`：本适配器忽略该字段；Codex 会话使用 `codex-app-server` JSON-RPC 而非 ACP 会话模式。
- `authMethod`：本适配器忽略该字段；`codex-app-server` 路径不使用 ACP `authenticate` 方式选择。
- `args`：在一次性回退里追加在适配器固定参数之后，在持久会话里追加在 `app-server` 子命令之后，每项为一个 argv 值，不做 shell 引号处理。
- `permissions`：`auto`（缺省）让 app-server 会话使用 `approvalPolicy` `never` 与 sandbox `danger-full-access`；`manual` 使用 `approvalPolicy` `on-request` 与 sandbox `workspace-write`。一次性回退只支持 `auto`，使用 `danger-full-access`，并在启动前拒绝 `manual` 配置。
- `env` 与 `cwd`：由 dsh-agents 应用到 CLI 进程；`env` 在继承的环境变量上追加。
- `transport`、`sshHost` 与 `timeoutMs`：`local` 在本机运行，`ssh` 经 dsh-ssh 在指定主机上运行，`timeoutMs` 用于取消超时运行。

## 安全模型

持久 app-server 会话遵循 profile 的 `permissions` 设置，一次性回退只在 `auto` 模式下以完全沙箱权限运行并拒绝 `manual`，因此每个 harness profile 都等同于允许它在工作区内行动。

- 默认 `auto` 模式下，app-server 会话使用 `approvalPolicy` `never` 与 sandbox `danger-full-access`：Codex 可以不弹出确认就读写文件并执行命令。
- `manual` 模式下，app-server 会话使用 `approvalPolicy` `on-request` 与 sandbox `workspace-write`，授权请求由 dsh-agents 呈现而不会被自动批准。
- 一次性回退只在 `auto` 模式下带 `--sandbox danger-full-access`：Codex 可以不弹出确认就读写文件并执行命令；`manual` 配置在进程启动前被拒绝。
- `ssh` 类型的 profile 经 dsh-ssh 在远端主机运行同样的协议或命令，权限模式相同。
- 本插件只拼 argv 并解析输出；不引入 shell，不注册网络路由，不保存凭据，也不提供设置入口。

## 已知限制

- 需要安装 dsh-agents 并由其提供 `agentsHarness` 服务；缺少该服务时本行空转，适配器不会注册。
- Codex 必须已经安装，并能通过 profile 的 `command` 或 `PATH` 找到；本包不随包携带 CLI，也不引入运行时依赖。
- 只支持非交互运行：登录流程与斜杠命令不可用；审批提示只在 `manual` 模式下经持久 app-server 会话提供。
- 模型、思考档位、CLI profile 与权限在持久会话里经 app-server JSON-RPC 参数传入而非 argv；一次性回退只在 `auto` 模式下传 `--profile <name>`、`--model <model>`、`model_reasoning_effort` 配置与 `--sandbox danger-full-access`。
- 一次性回退只读取 `thread.started`、类型为 `agent_message` 的 `item.completed`、`turn.failed` 与 `error` 事件；其他事件类型和非 JSON 行都会被忽略。
- 适配器不做 shell 引号处理；每个 `args` 项就是一个 argv 值，shell 语法不会被解释。

## 许可证

Apache-2.0.
