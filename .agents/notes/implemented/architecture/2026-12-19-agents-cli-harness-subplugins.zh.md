# Agent Note: 面向智能体小队的 CLI Harness 子插件家族

Status: implemented

## Problem

DSH 会话此前只能委派给进程内子代理，已经使用 Claude Code、Codex、Kimi Code 或 Antigravity CLI agent 的团队无法从小队或模型侧触达它们。把四个 CLI 都嵌进 `dsh-agents` 会把四家供应商协议、各自登录状态与发布节奏绑到同一个插件上；把远端 CLI 路由到手机桥接则会把宿主侧执行与客户端协议绑在一起。面向用户的契约见 [dsh-agents README](../../../../packages/dsh-agents/README.zh.md)。

## Decision

CLI Harness 以按适配器拆分的子插件家族交付，注册到 `dsh-agents` 发布的 `agentsHarness` cordis 服务上。四个 host-only cordis bundle——`dsh-agents-claude-code`、`dsh-agents-codex`、`dsh-agents-kimi-code` 与 `dsh-agents-antigravity`——各自只注册一个适配器（`claude-code`、`codex`、`kimi-code`、`antigravity`），别无其他：没有浏览器半区、没有设置卡、没有 HTTP 路由。安装适配器即是主动启用，配置账本（`$DSH_HOME/dsh-agents/harnesses.json`）、本机与 `ssh` 运行器、版本探测以及子代理和工具注册仍归 `dsh-agents`。

启用的 Harness 配置成为一个原生 DSH 子代理提供方，名为 `agents-harness:<id>`，`inheritsParentContext: false`，且不支持 agent 选项、预设、输出 schema 与深度限制；同时注册一个面向模型的工具，名为 `subagent_` 加把配置 id 中的 `-` 换成 `_` 的结果。运行是一次性外部进程，只接受文本提示词、不接收后续消息，并以运行时的子代理完成通知送达结果。

小队成员通过 `MemberDefinition` 可选的 `harness` 字段绑定 Harness 配置，它与 `preset`、`permission`、`model`、`reasoningEffort` 互斥。这类成员运行直接启动 CLI 而不创建 DSH 会话：提示词把成员简报与 `firstMessage` 以空行拼接，工作目录是小队钉住的工作区路径或宿主进程当前目录，运行记录携带 `harness` 而没有会话 id。Lead 名册写出每个 Harness 成员的 Harness 名、适配器标签与可调用工具，让 Lead 通过该工具委派。手机桥接的 `squads.v1` 通道镜像这两个可选字段 `Member.harness?` 与 `Run.harness?`：`Run.sessionId` 可缺省，只在 `harness` 缺席时出现；两者都不带的运行行以 `squads-unavailable` 拒绝；整队运行从不携带 `harness`。

远端 Harness 配置在同一份配置上使用第二种传输——`transport: 'ssh'` 加一个 `dsh-ssh` 主机别名——而不是另加执行包。运行器先解析远端 `$HOME`，在 `umask 077` 下创建 `$HOME/.dsh/dsh-agents/harness-runs/<runId>/`（0700 目录），经 `dsh-ssh` 的 upload 面把本地 0600 临时文件 `prompt.txt`、`cmd.sh`、`wrapper.sh` 上传进去，可用 `setsid` 时脱离启动、否则用 `nohup`，每秒轮询一次状态，原子写入退出码，在传输每次调用 2 MiB 上限内用有界 base64 分片读取 stdout 最后 16 MiB 与 stderr 最后 256 KiB，结算后删除运行目录（杀进程无法确认或取消截止时间触发时除外），并先以 SIGTERM、5 秒后以 SIGKILL 取消整个进程组。设备 A 的 DSH 经 SSH 运行设备 B 的 CLI；设备 B 只需要 SSH 与已安装、已登录的 CLI。

### Adapter boundary

适配器只构建 argv 并解析输出；它们从不 spawn 进程、不保存凭据、不增加路由；已存在的适配器 id 会被跳过，使独立安装与聚合安装能够共存。配置的 `command`、`model`、`args`、`env`、`cwd`、`transport`、`sshHost` 与 `timeoutMs` 由 `dsh-agents` 运行器施加，各适配器在设置了模型时追加 `--model`，并原样追加配置的 `args`。各适配器遵循供应商当前的无头 CLI 文档；本机只有 Claude Code 可做真实的 `--version` 探测，Codex、Kimi Code 与 Antigravity 则经 fixture 化的 stdout 与 stderr 信封验证。

## Verification

`packages/dsh-agents` 的 Harness 测试——`harness-ledger.spec.ts`、`harness-protocol.spec.ts`、`harness-service.spec.ts`、`harness-routes.spec.ts`、`harness-subagent.spec.ts`、`harness-member.spec.ts` 与 `client-harness.spec.tsx`——覆盖配置账本、草稿校验、路由、子代理与工具注册、小队成员绑定与面板；`pnpm --filter @linxin666/dsh-agents test` 连同这些测试一起通过。每个适配器包运行 `adapter.spec.ts` 与 `registration.spec.ts`；`dsh-remote-bridge` 的 `squads.spec.ts` 覆盖可选 `harness` 字段与运行行拒绝。文档改动运行 `node scripts/verify-docs.mjs` 与 `node scripts/emoji-audit.mjs`。

## Alternatives considered

把四个 CLI 都嵌进 `dsh-agents` 被否决：它把四家供应商协议、登录状态与发布节奏绑到同一个插件上，并让每个 CLI 都随小队包发布。按适配器拆分的子插件家族让部署只安装用到的 CLI，并把各自的解析规则留在自己的包里。

内置 ACP（Agent Client Protocol）传输被否决：四个目标 CLI 并没有统一的稳定 ACP 面——Kimi Code 提供 `acp` 子命令，其余几个暴露各自的无头命令行或需要第三方适配器，适配器必须对准各供应商真实的无头 CLI；共享协议层只会增加对供应商未统一提供接口的依赖。

把远端传输路由到 `dsh-remote-bridge` 被否决：那个包是手机客户端协议面，不是执行传输。改用 `dsh-ssh` 复用宿主已配置的 SSH 别名，远端机器只需要 SSH 与 CLI，不必另装 DSH。

把 Harness 运行包装成 DSH 会话被否决：会话意味着 DSH 侧历史、后续轮次与模型选择，而外部 CLI 并不支持这些。一次性子代理提供方加不带会话 id 的运行记录才符合实际行为。

## Consequences

Harness 运行是一次性的：不接收后续或引导消息，不流式推送进度，结果只在 CLI 退出时到达。输出保留各流的尾部：stdout 16 MiB、stderr 256 KiB、诊断 4 KiB，Harness 提示词限制在 32000 字符以内。每个适配器都以供应商的全权限参数无人值守运行其 CLI（`claude --dangerously-skip-permissions`、Codex `danger-full-access`、Kimi Code print 模式的自动非交互权限、Antigravity `--dangerously-skip-permissions`），配置的 command、args、env 与 cwd 以宿主用户权限（或 SSH 账户权限）执行。`dsh-agents` 没有自己的凭据存储，但 `env` 值（包括放入的 API key）以明文存放在仅所有者可读的 Harness 账本（0600）中并返回给受信任面板；提示词经 stdin 或 argv 发往供应商的模型。插件正常卸载会取消所有被跟踪的运行；宿主异常崩溃后，脱离的本地或远端 CLI 进程可能仍在运行，而记录里的运行会在下次打开时标为 failed。Harness 成员不能钉住 DSH 预设、权限、模型或思考档位，小队未钉住工作区时其 cwd 回落到宿主进程当前目录。Harness 账本与小队账本相互独立，因此 Harness 账本损坏时省略 Harness 状态而不是让小队页面失败。

每个适配器必须作为独立子插件安装，其 CLI 二进制也必须已安装并登录；未装适配器的启用配置不注册提供方也不注册工具。`ssh` 传输要求挂载 `dsh-ssh` 并在那里配置好别名，远端 `cwd` 相对远端 `$HOME`。适配器行为遵循供应商当前文档，因此供应商 CLI 变更可能要求适配器更新。
