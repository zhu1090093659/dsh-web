# @linxin666/dsh-agents-antigravity

[English](README.md) | 中文

面向 DeepSeek Harness 的纯宿主 cordis bundle 插件：把 Antigravity CLI 适配器注册进 dsh-agents 的 agentsHarness 服务。安装插件后即可在 agents 面板里选择 `antigravity` 适配器，所有 harness profile 均在 dsh-agents 拥有的 agents 面板中配置。

## 是什么

- 当 dsh-agents 运行时，把 `antigravity` 适配器注册进 `agentsHarness` 服务；本插件没有浏览器半区、没有设置卡，也不注册 HTTP 路由。
- 拼出无头命令行 `agy --prompt=<prompt> --output-format json --dangerously-skip-permissions`；profile 里模型非空时追加 `--model <model>`，随后原样追加 profile 的 args。提示词作为单个 `--prompt=<prompt>` argv 值传入，不发送标准输入。
- 解析 JSON 结果信封：`status` 为 `SUCCESS`，或没有 status 且没有 error 时，返回 `ok` 与 `response` 文本；存在 `conversation_id` 时作为会话 ID 上报。
- status 不是 `SUCCESS` 时，以信封的 `error` 失败；没有 error 字段时以 `Antigravity reported status "<status>"` 失败。不是 JSON 信封的输出会以 stderr 首行或固定文案失败。
- profile 的 `command`、`model`、`args`、`env`、`cwd`、`transport`、`sshHost` 与 `timeoutMs` 都由 dsh-agents 应用；适配器绝不改动 profile。

## 安装

```sh
dsh plugin --profile web add @linxin666/dsh-agents-antigravity@latest
```

该 bundle 插入一条名为 `dsh-agents-antigravity` 的宿主行。同一 profile 中还必须安装并启用 dsh-agents：`agentsHarness` 服务与 agents 面板都归它所有，两行都挂载后适配器才会出现在面板的适配器列表里。

## 配置

在 agents 面板里创建 harness profile 并选择 `antigravity` 适配器。本包不保存自己的配置；下列 profile 字段由 dsh-agents 读取并交给适配器。

- `command`：要执行的程序；留空则使用 `agy`，首尾空白会被裁掉。
- `model`：非空时以 `--model <model>` 传入；留空则沿用 CLI 默认模型。
- `args`：追加在适配器固定参数之后，每项为一个 argv 值，不做 shell 引号处理。
- `env` 与 `cwd`：由 dsh-agents 应用到 CLI 进程；`env` 在继承的环境变量上追加。
- `transport`、`sshHost` 与 `timeoutMs`：`local` 在本机运行，`ssh` 经 dsh-ssh 在指定主机上运行，`timeoutMs` 用于取消超时运行。

## 安全模型

适配器以无人值守、完全权限的方式启动 Antigravity，因此每个 harness profile 都等同于允许它在工作区内不经确认直接行动。

- 每次调用都带 `--dangerously-skip-permissions`：Antigravity 可以不弹出确认就读写文件并执行命令。
- `ssh` 类型的 profile 经 dsh-ssh 在远端主机运行同样的无人值守命令，权限相同。
- 本插件只拼 argv 并解析输出；不引入 shell，不注册网络路由，不保存凭据，也不提供设置入口。

## 已知限制

- 需要安装 dsh-agents 并由其提供 `agentsHarness` 服务；缺少该服务时本行空转，适配器不会注册。
- Antigravity 必须已经安装，并能通过 profile 的 `command` 或 `PATH` 找到；本包不随包携带 CLI，也不引入运行时依赖。
- 只支持无头运行：交互式授权提示、登录流程与斜杠命令不可用。
- 提示词作为单个 `--prompt=<prompt>` argv 值传入，超大提示词受操作系统参数长度上限约束；dsh-agents 把 Harness 提示词限制在 32000 字符以内。
- 标准输出必须只有一个 JSON 结果信封；stdout 里混入警告或信封形状改变时会直接失败，不做猜测。

## 许可证

Apache-2.0.
