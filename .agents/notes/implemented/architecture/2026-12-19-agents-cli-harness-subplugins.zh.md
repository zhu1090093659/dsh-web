# Agent Note: 面向智能体小队的 CLI Harness 子插件家族

Status: implemented

## Problem

DSH 会话此前只能委派给进程内子代理，已经使用 Claude Code、Codex、Kimi Code 或 Antigravity CLI agent 的团队无法从小队或模型侧触达它们。把四个 CLI 都嵌进 `dsh-agents` 会把四家供应商协议、各自登录状态与发布节奏绑到同一个插件上；把远端 CLI 路由到手机桥接则会把宿主侧执行与客户端协议绑在一起。面向用户的契约见 [dsh-agents README](../../../../packages/dsh-agents/README.zh.md)。

## Decision

CLI Harness 以按适配器拆分的子插件家族交付，注册到 `dsh-agents` 发布的 `agentsHarness` cordis 服务上。四个 host-only cordis bundle——`dsh-agents-claude-code`、`dsh-agents-codex`、`dsh-agents-kimi-code` 与 `dsh-agents-antigravity`——各自只注册一个适配器（`claude-code`、`codex`、`kimi-code`、`antigravity`），别无其他：没有浏览器半区、没有设置卡、没有 HTTP 路由。安装适配器即是主动启用，配置账本（`$DSH_HOME/dsh-agents/harnesses.json`）、本机与 `ssh` 传输、版本探测以及子代理和工具注册仍归 `dsh-agents`。

启用的 Harness 配置成为一个原生 DSH 子代理提供方，名为 `agents-harness:<id>`，`inheritsParentContext: false`，且不支持 agent 选项、预设、输出 schema 与深度限制；同时注册一个面向模型的工具，名为 `subagent_` 加把配置 id 中的 `-` 换成 `_` 的结果。四个官方适配器的运行改为持久流式会话：Kimi Code 与 Antigravity 说 ACP（`kimi acp` / `agy acp`，NDJSON stdio 上的 JSON-RPC 2.0，驱动 `packages/dsh-agents/src/host/harness-driver-acp.ts`）；Claude Code 说原生 stream-json 模式（`claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages`，驱动 `harness-driver-claude.ts`）；Codex 说原生 app-server JSON-RPC 协议（`codex app-server`，驱动 `harness-driver-codex.ts`）。四个适配器子插件在各自的适配器包里通过 `protocol: { kind, launch(profile) }` 声明这一点。旧一次性调用与运行器只保留给未声明 `protocol` 的自定义适配器，或 `dshSsh` 面缺少 `openChannel` 的 `ssh` 部署。DSH 的 `subagent_<id>` 激活仍向 DSH 交付唯一一份最终 `SubagentResult`，底层会话则保持打开，供实时 UI 追加消息、取消与权限审批（模型不能对该外部运行调用 `send_message`）；模型工具立即返回激活名。

Harness 配置有一个可选的 `permissions: 'auto' | 'manual'` 字段（默认 `auto`，在 `protocol.ts` 校验、持久化进 `harnesses.json`、可在面板表单中编辑）。`auto` 自动应答 CLI 的权限请求：ACP 优先选一次性的 `allow_once`，其次 `allow_always`，遇到选择题（同一 allow 类型有多个选项）时停在会话上等人工选择而不是猜测，Claude 自动模式用 `--dangerously-skip-permissions`，Codex 自动模式用 `approvalPolicy: 'never'` 与 `sandbox: 'danger-full-access'`。`manual` 把请求停在会话上（`status: waiting-permission`）并送到实时 UI：ACP 按发来的选项原样提供，Claude 的 `can_use_tool` 提供 allow/deny，Codex 命令与文件修改审批提供 `accept`/`acceptForSession`/`decline`/`cancel`；Claude 手动模式用 `--permission-prompt-tool=stdio --permission-mode default` 启动，Codex 手动模式用 `approvalPolicy: 'on-request'` 与 `sandbox: 'workspace-write'`。Claude Code、Codex 与 Antigravity 适配器的一次性回退会在进程启动前拒绝 `manual` 配置，而不是绕过权限。

持久会话语义在 `packages/dsh-agents/src/host/harness-session.ts`：每个会话一个进程；一轮把助手文本块、思考块、工具调用与更新、状态或错误条目流式写入有界记录（300 条、每条 32000 字符）；一轮结算后会话回到 `idle` 并接受追加消息；取消中止当前轮次而不关闭会话；关闭结束进程。限制：空闲会话 30 分钟后关闭，已关闭/失败的快照保留 10 分钟可查，最多保留 16 个存活会话（逐出最久未动的空闲会话；一个空闲会话都没有时，新启动以 `harness-session-limit` 拒绝）。插件正常卸载会取消或关闭所有会话；宿主异常崩溃后，脱离的进程可能仍在运行。模型钉住：Claude 传 `--model`，Codex 在 `thread/start` 传配置模型，ACP 在 `session/new` 后通过 `session/set_config_option` 施加；agent 未声明或拒绝的 ACP 模型钉住会让会话启动失败。

实时 wire API（`packages/dsh-agents/src/host/routes.ts` 与 `protocol.ts`）暴露 `GET /dsh-agents/api/harness/live`（可选过滤 `id`、`callId`、`parentSessionId`、`runId`、`profileId`；空查询返回全部会话，应答 `{ sessions: HarnessLiveSessionView[] }`）、`POST /harness/message`（`{ id, text }` → `{ session }`，启动追加轮次并立即返回运行中快照；空文本或超过 32000 字符是 `invalid-request`，忙碌会话返回 409 `harness-session-busy`）、`POST /harness/cancel`（`{ id }` → `{ session }`）、`POST /harness/permission`（`{ id, requestId, optionId }` → `{ session }`；请求或选项对不上返回 409 `harness-permission-unknown`）与 `POST /harness/close`（`{ id }` → `{ ok: true }`）。新增错误码为 `harness-session-not-found`（404）、`harness-session-busy`（409）、`harness-session-closed`（409）、`harness-session-limit`（503）与 `harness-permission-unknown`（409）。所有路由沿用 loopback 与同源围栏；写操作路由仅接受 POST JSON，请求体上限 64 KiB。

原生 DSH 会话 UI 集成在 `packages/dsh-agents/src/client/`：自定义 `tool.call.toolview` 槽位按每个启用配置的派生 wire 工具名 `subagent_<snake id>` 注册，在 DSH 对话工具卡片内渲染实时流式进度、权限按钮、追加消息框、取消与关闭（轮询 `/harness/live?callId=...`）；现有会话面板活动现在也列出当前 DSH 会话的 Harness 会话，作为可展开的 `harness:<id>` 条目并带状态与停止操作，同时按 `dsh-agents` 活动 id 注册 `conversation.session.panel.activity.item.content` 在那里渲染实时记录；agents 面板的运行记录按 `runId` 匹配 Harness 成员运行并显示实时记录；Harness 表单带有权限审批下拉；已补齐 zh/en/ru 文案。DSH 宿主自有的外部子代理区域没有改动——它的外部提供方缝仍然只承载最终结果，并把外部叶子显示为静态行——因此流式进度出现在工具卡片、本包的会话面板活动与 agents 面板。

小队成员通过 `MemberDefinition` 可选的 `harness` 字段绑定 Harness 配置，它与 `preset`、`permission`、`model`、`reasoningEffort` 互斥。这类成员运行直接启动 CLI 而不创建 DSH 会话：提示词把成员简报与 `firstMessage` 以空行拼接，工作目录是小队钉住的工作区路径或宿主进程当前目录，运行记录携带 `harness` 而没有会话 id，并在首轮结算时（或一次性兜底路径在 CLI 退出时）结算；后续轮次不记录为新的账本运行。Lead 名册写出每个 Harness 成员的 Harness 名、适配器标签与可调用工具，让 Lead 通过该工具委派。手机桥接的 `squads.v1` 通道镜像 `Member.harness?`、`Run.harness?` 与新增的 `Squad.leadHarness?`：`Run.sessionId` 可缺省，只在 `harness` 缺席时出现；两者都不带的运行行与同时携带 `leadPreset` 与 `leadHarness` 的小队行都以 `squads-unavailable` 拒绝；Harness 担任 Lead 的整队运行携带 `harness` 而没有会话 id。

小队 Lead 也可以绑定 Harness 配置：`TeamDefinition.leadHarness` 与 `leadPreset` 互斥，`protocol.ts` 在 `team` 草稿与 `agent-tools.ts` 的 `squads_create`/`squads_update` 中校验这一点（更新工具在只设置其中一侧时自动清除另一侧）。`AgentsHostService.runSquad` 遇到 `leadHarness` 时走 `runHarnessSquad`：校验配置存在且启用，写入带 `harness` 而无 `sessionId` 的 `kind: 'squad'` 运行记录，提示词由 `host/squad.ts` 的 `harnessLeadPrompt` 生成（小队名、目标、成员运行时与完整简报，以及外部 CLI 没有 DSH 子代理与任务板工具、应直接用自己的工具完成目标的说明），并把 `firstMessage` 追加为空行分隔的下一段；协议适配器打开带 `runId` 的持久会话并异步跑首轮，否则回落到一次性运行器，首轮结算时运行记录结算为 `settled` 或 `failed`。Harness Lead 没有 DSH 会话、原生 Team 模式或任务板；`SquadTeamSection` 在该场景陈述 Lead 由哪个外部 Harness 运行，Harness 成员行显示其 Harness 名称而不是 DSH 继承项，`RunHistory` 为带 `harness` 的整队运行保留 Harness 徽标、目标详情与按 `runId` 匹配的实时记录。

客户端新增 `packages/dsh-agents/src/client/agent-mention.ts`，通过可选注入的 `inputTriggers` 服务注册一个 `@` 触发源（名 `agents`，order -1，注册前不需要 `dsh-agents` 增加 `inject` 依赖，只在 `package.json` 声明 `dsh-client-ui-input-trigger` 的类型开发依赖与 client inject 项）。候选分组「智能体」列出所有小队成员（标注所属小队与 DSH 预设/Harness 运行方式）与已启用的 Harness 配置，重名成员用 `小队名/成员名`、与成员或同名 Harness 冲突的配置用 `名称 (Harness)` 去重；菜单按 handle、名称、小队与运行方式过滤排序。首位（leading）选取返回一个 `CommandClaim`（token 为 `@handle `，自定义 hint），回车提交时直接调用运行路径：DSH 成员经 `POST /run` 新建并打开成员会话；Harness 成员经 `POST /run` 启动 Harness 会话；直接选 Harness 配置调用新增的 `POST /dsh-agents/api/harness/run`（`{ harnessId, firstMessage, parentSessionId? }` → `{ id, session? }`，仅接受有流式协议的启用配置，不写小队账本）。两条运行路由都接受可选的 `parentSessionId`（有界不透明句柄，路由把它转为 `run` 的 origin 或 `openSession` 选项），让 Harness 会话出现在当前 DSH 会话的活动面板。手工输入 `@handle` 加空格由 `matchSpace` 依赖本地缓存状态认领；持久化草稿中的芯片由 `matchClaim` 重新解析同一 handle；行内（非首位）`@` 选取只返回纯文本 `@handle `，不接管整段草稿。提交拒绝附件（本地返回错误而不调用运行路由），空任务按成员简报启动，直接唤醒 Harness 配置则要求任务文本。Harness 唤醒还会把目标写入 `harness-wake.ts` 的单一活跃目标 store，并通过根作用域 `shell.overlay` 列表槽位（id `dsh-agents.harness-wake`）挂载 `HarnessWakeOverlay.tsx`：面板固定在视口右上（窄屏改为底部），按 `id` 或 `runId` 复用 `useHarnessLive` 与 `HarnessLiveTranscript` 展示实时记录、状态、继续追问、取消、关闭与收起，不依赖主面板或右侧栏状态；没有实时会话（一次性兜底或已结束/过期）时说明状态而不是无限加载。

远端 Harness 配置在同一份配置上使用第二种传输——`transport: 'ssh'` 加一个 `dsh-ssh` 主机别名——而不是另加执行包。`dshSsh` 兄弟服务现在也转发 `openChannel(alias, command, { signal }) -> Promise<DshSshChannel>`：共享连接池上的一条长生命周期远端 stdio 通道，没有 PTY、闸门或状态，协议、超时与清理归调用方。`dsh-agents` 用它跑 SSH 持久 Harness 会话：解析远端 `$HOME`，在 `umask 077` 下创建 `$HOME/.dsh/dsh-agents/harness-sessions/<uuid>/`（0700），上传 `session.sh`（本地 0600 临时文件；包含 cwd、导出的 env（包括任何密钥）、写 pid 文件与 `exec <argv>`），经该通道打开 `sh session.sh`，关闭时杀掉 pid（先 TERM 再经兜底 exec 发 KILL）并删除会话目录；启动失败也会删除。若 `dsh-ssh` 不提供 `openChannel`，ssh 配置回落到一次性运行器（保留其 `harness-runs/<runId>/` 远端目录、16 MiB stdout / 256 KiB stderr 尾部与 4 KiB 诊断上限）。设备 A 的 DSH 经 SSH 运行设备 B 的 CLI；设备 B 只需要 SSH 与已安装、已登录的 CLI。

### Adapter boundary

适配器只构建 argv 并解析输出；它们从不 spawn 进程、不保存凭据、不增加路由；已存在的适配器 id 会被跳过，使独立安装与聚合安装能够共存。各适配器为持久流式协议声明 `protocol: { kind, launch(profile) }`，并为兜底路径保留一次性调用；Claude Code、Codex 与 Antigravity 的一次性调用会在进程启动前拒绝 `manual` 配置，而不是传绕过权限的参数。配置的 `command`、`model`、`args`、`env`、`cwd`、`transport`、`sshHost`、`timeoutMs` 与 `permissions` 由 `dsh-agents` 的会话宿主或运行器施加。各适配器遵循供应商当前的无头 CLI 文档；协议行为由 fixture 驱动的测试覆盖。

## Verification

`pnpm --filter @linxin666/dsh-agents test` 通过 42 个文件 / 449 个测试，含驱动、会话、实时路由与 UI 测试（`harness-driver-acp.spec.ts`、`harness-driver-claude.spec.ts`、`harness-driver-codex.spec.ts`、`harness-session.spec.ts`、`harness-session-transport.spec.ts`、`harness-routes-live.spec.ts`、`client-harness-live.spec.tsx`、`harness-stream-e2e.spec.ts`，以及既有的账本、协议、服务、子代理、成员、面板测试与新增的 `agent-mention.spec.ts`、`client-harness-lead.spec.tsx`、`client-harness-wake.spec.tsx`）。四个适配器包分别通过 20（claude-code）、21（codex）、19（kimi-code）与 20（antigravity）个测试；`pnpm --filter @linxin666/dsh-ssh test` 通过 57 个文件 / 526 个测试（含 `service-channel.spec.ts`）；`dsh-remote-bridge` 的 `tests/squads.spec.ts` 通过 34 个测试。门禁——build、typecheck、lint、docs、i18n、emoji、aggregate、test:scripts 与 runtime-deps——通过，所改包（dsh-agents、dsh-i18n、dsh-remote-bridge）的 test-standards 检查无新增违规。文档改动运行 `node scripts/verify-docs.mjs`、`node scripts/emoji-audit.mjs` 与 `node scripts/i18n-audit.mjs --check`。

## Alternatives considered

把四个 CLI 都嵌进 `dsh-agents` 被否决：它把四家供应商协议、登录状态与发布节奏绑到同一个插件上，并让每个 CLI 都随小队包发布。按适配器拆分的子插件家族让部署只安装用到的 CLI，并把各自的解析规则留在自己的包里。

给四个 CLI 共用一条 ACP 传输被否决，因为 ACP 只存在于说它的 agent 上：Kimi Code 与 Antigravity 提供 `acp` 子命令，而 Claude Code 与 Codex 需要第三方 ACP 适配器。因此官方二进制保留各自的原生流式协议——Claude Code stream-json 与 Codex app-server——由共享的 ACP 驱动服务 Kimi Code 与 Antigravity；供应商提供原生协议时用原生协议，说 ACP 的 agent 用 ACP。

把远端传输路由到 `dsh-remote-bridge` 被否决：那个包是手机客户端协议面，不是执行传输。改用 `dsh-ssh` 复用宿主已配置的 SSH 别名，远端机器只需要 SSH 与 CLI，不必另装 DSH。

把 Harness 运行包装成 DSH 会话被否决：DSH 会话意味着 Host 拥有的历史、后续轮次与模型选择，而该进程的协议属于外部 CLI。Harness 保留自己的持久会话管理器，经实时路由与原生工具视图暴露它，并以不带 DSH 会话 id 的方式记录小队运行。

把一次性运行器保留为主执行模型被否决：追加消息、取消与实时进度都是用户可见需求；持久流式是主路径，一次性运行器只作为没有 `protocol` 的自定义适配器或没有 `openChannel` 的 ssh 部署的兜底保留。

让 Harness Lead 假装能驱动 DSH 成员或原生任务板被否决：外部 CLI 进程拿不到 DSH 的 `subagent`、`squad` 与任务板工具，注入这些能力需要给 CLI 另加 MCP 或宿主桥；因此 Harness Lead 只拿到写进首轮提示词的静态名册与目标，并由自身的 CLI 工具完成工作，DSH Lead 继续独占原生 Team 模式。

为 `@` 唤醒另做输入框接管或宿主消息拦截被否决：DSH `inputTriggers` 已经提供 `@` 候选、首位空格认领、命令芯片、`matchSpace`/`matchClaim` 与异步提交闭包，触发源通过 `CommandClaim` 复用该管线即可获得草稿持久化与失败回滚，无需修改 DSH 源码或在宿主拦截普通消息。

## Consequences

持久会话把每个 CLI 绑到一个进程，并保留最多 300 条、每条 32000 字符的记录；空闲会话 30 分钟后关闭，已关闭/失败的快照保留 10 分钟可查，最多保留 16 个存活会话（逐出最久未动的空闲会话；一个空闲会话都没有时，新启动以 `harness-session-limit` 拒绝）。插件正常卸载会取消或关闭所有会话；宿主异常崩溃后，脱离的本地或远端进程可能仍在运行。`auto` 保留此前无人值守的全权限行为，`manual` 则把 CLI 权限请求送到本机 loopback/同源 UI。后续轮次不记录为新的账本运行，进程退出后也没有协议级会话恢复。

已知限制：DSH 自有的内置外部子代理列表不显示进度（它的外部提供方缝仍然只承载最终结果，并把外部叶子显示为静态行），因此流式进度走工具卡片、会话面板活动与 agents 面板；Claude/Codex 走 ACP 需要第三方适配器，官方二进制改用各自的原生流式协议；Codex 除命令/文件修改审批之外的服务端请求以 `-32601` 拒绝；ACP 除消息/思考块与工具调用之外的 update 变体被忽略；SSH 持久会话要求 `dsh-ssh` 构建带 `openChannel`。配置的 command、args、env 与 cwd 以宿主用户权限（或 SSH 账户权限）执行：`dsh-agents` 没有自己的凭据存储，但 `env` 值（包括任何 API key）以明文存放在仅所有者可读的 Harness 账本（0600）中，并也会写进远端 0700 会话目录的 `session.sh`（关闭或启动失败后删除）；提示词经 stdio 发往供应商的模型。Harness 成员不能钉住 DSH 预设、权限、模型或思考档位，小队未钉住工作区时其 cwd 回落到宿主进程当前目录。Harness Lead 在 DSH 之外运行，拿不到原生 Team 模式、任务板或 DSH 子代理工具，也不能调用名册成员，名册与目标只作为首轮提示词上下文由其 CLI 工具自行完成；直接唤醒 Harness 配置要求适配器声明持久流式协议，不写小队账本，只在当前会话活动面板展示实时会话；`@` 唤醒拒绝附件，行内 `@` 只插入纯文本；悬浮实时面板是客户端内存状态，刷新页面后不自动重新弹出，会话在存活期内仍保留在当前 DSH 会话的活动面板中。Harness 账本与小队账本相互独立，因此 Harness 账本损坏时省略 Harness 状态而不是让小队页面失败。

每个适配器必须作为独立子插件安装，其 CLI 二进制也必须已安装并登录；未装适配器的启用配置不注册提供方也不注册工具。`ssh` 传输要求挂载 `dsh-ssh` 并在那里配置好别名，远端 `cwd` 相对远端 `$HOME`（持久会话给出绝对路径时按绝对路径运行）。适配器行为遵循供应商当前文档，因此供应商 CLI 变更可能要求适配器更新。
