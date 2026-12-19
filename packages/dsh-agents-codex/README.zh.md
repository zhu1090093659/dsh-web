# @linxin666/dsh-agents-codex

[English](README.md) | 中文

面向 DeepSeek Harness 的纯宿主 cordis bundle 插件：把 Codex CLI 适配器注册进 dsh-agents 的 agentsHarness 服务。安装插件后即可在 agents 面板里选择 `codex` 适配器，所有 harness profile 均在 dsh-agents 拥有的 agents 面板中配置。

## 是什么

- 当 dsh-agents 运行时，把 `codex` 适配器注册进 `agentsHarness` 服务；本插件没有浏览器半区、没有设置卡，也不注册 HTTP 路由。
- 拼出无头命令行 `codex exec --json --sandbox danger-full-access --skip-git-repo-check`；profile 里模型非空时追加 `--model <model>`，随后原样追加 profile 的 args，并以 `-` 结尾让 Codex 从标准输入读取提示词。
- 读取 JSONL 事件流：`thread.started` 提供 `thread_id` 作为会话 ID，最后一条 item 类型为 `agent_message` 的 `item.completed` 事件作为运行文本，`turn.failed` 或 `error` 事件用 `event.message` 或 `event.error.message` 让运行失败；非 JSON 行会被忽略。
- 事件流里没有 agent 消息时，以 `the Codex event stream ended without an agent message` 失败。
- profile 的 `command`、`model`、`args`、`env`、`cwd`、`transport`、`sshHost` 与 `timeoutMs` 都由 dsh-agents 应用；适配器绝不改动 profile。

## 安装

```sh
dsh plugin --profile web add @linxin666/dsh-agents-codex@latest
```

该 bundle 插入一条名为 `dsh-agents-codex` 的宿主行。同一 profile 中还必须安装并启用 dsh-agents：`agentsHarness` 服务与 agents 面板都归它所有，两行都挂载后适配器才会出现在面板的适配器列表里。

## 配置

在 agents 面板里创建 harness profile 并选择 `codex` 适配器。本包不保存自己的配置；下列 profile 字段由 dsh-agents 读取并交给适配器。

- `command`：要执行的程序；留空则使用 `codex`，首尾空白会被裁掉。
- `model`：非空时以 `--model <model>` 传入；留空则沿用 CLI 默认模型。
- `args`：追加在适配器固定参数之后、`-` 标准输入占位符之前，每项为一个 argv 值，不做 shell 引号处理。
- `env` 与 `cwd`：由 dsh-agents 应用到 CLI 进程；`env` 在继承的环境变量上追加。
- `transport`、`sshHost` 与 `timeoutMs`：`local` 在本机运行，`ssh` 经 dsh-ssh 在指定主机上运行，`timeoutMs` 用于取消超时运行。

## 安全模型

适配器以无人值守、完全沙箱权限的方式启动 Codex，因此每个 harness profile 都等同于允许它在工作区内不经确认直接行动。

- 每次调用都带 `--sandbox danger-full-access`：Codex 可以不弹出确认就读写文件并执行命令。
- `ssh` 类型的 profile 经 dsh-ssh 在远端主机运行同样的无人值守命令，权限相同。
- 本插件只拼 argv 并解析输出；不引入 shell，不注册网络路由，不保存凭据，也不提供设置入口。

## 已知限制

- 需要安装 dsh-agents 并由其提供 `agentsHarness` 服务；缺少该服务时本行空转，适配器不会注册。
- Codex 必须已经安装，并能通过 profile 的 `command` 或 `PATH` 找到；本包不随包携带 CLI，也不引入运行时依赖。
- 只支持无头运行：交互式授权提示、登录流程与斜杠命令不可用。
- 只读取 `thread.started`、类型为 `agent_message` 的 `item.completed`、`turn.failed` 与 `error` 事件；其他事件类型和非 JSON 行都会被忽略。
- 适配器不做 shell 引号处理；每个 `args` 项就是一个 argv 值，shell 语法不会被解释。

## 许可证

Apache-2.0.
