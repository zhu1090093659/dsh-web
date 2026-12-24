# Agent Note: 基于 sdk-preset JSON-RPC 的远程预设回合回退与输入框常驻错误提示

Status: implemented

## Problem

在远端宿主回合桥未运行时，从远程会话视图向 SSH 主机发送消息会立刻把消息弹回输入框，且看不到任何报错。两个独立缺陷叠加：非宿主桥回退此前启动 `dsh --profile headless --json`，其 one-shot runner（`@deepseek-ai/dsh-headless` 的 `assertAdoptable`）直接拒绝 `agentPreset` 投影非空的会话（报 `runs under agent preset "liangshen", which the one-shot runner does not compose`）。先前随附的预设 overlay hook 无法挽救这条路径，因为它只在 `agent/created` 挂载预设、之后再追加 `{ agentPreset: null, dshSshPreset }` 事件——这发生在 `sessionQuery.observeSession` 已被拒绝之后，而且与注册表自身的 `recordComposition` 存在竞争。此外，为桌面宿主安装的插件包（例如声明 `engines.dsh >=0.3.0-rc.4` 的 `dsh-liangshen` 0.4.31）在较旧的 PATH `dsh`（如 Homebrew CLI `0.3.0-rc.3`）下会被 DSH 加载器版本门禁禁用，而 `sdk-preset` profile 还需要继承 `profiles/headless/cordis.patch.yml` 中的模型 provider 与 MCP client 补丁。客户端这边，`turn_done` 恢复草稿后紧接着重新订阅会话，返回的 `snapshot` 帧在 `applySnapshotPage` 中把 `error` 重置为 `null`；唯一的错误横幅又位于长滚动时间线顶部，于是每次失败看上去都像「发出后又弹回输入框」的无声故障。

## Decision

当宿主桥不可用（或套接字消失且不用于插话）时，`RemoteProjectsManager.runRemoteTurn` 对文本与图片回合统一调用同一套回退启动器（`remote-scripts.ts` 的 `buildRemoteTurnCommand` / `buildRemoteTurnStdin`）。所有输入（cwd、可选 sessionId、permissionMode、dshBin、dshHome、provider、model、reasoningEffort、agentPreset、prompt 与 base64 图片）以 JSON 经 stdin 传给一个内嵌 base64 Node 启动器（外层先跑 `REMOTE_PATH_SETUP`），不把路径或提示词拼进 shell 位置参数。`manager` 按显式帧模型覆盖、缓存会话模型、设备 `defaultModel` 的顺序解析模型路由。该命令的 SSH 前台部分只是跟随器：它在远端以独立会话（detached）启动真正的启动器，把启动器 NDJSON 写入 `$DSH_HOME/dsh-ssh-turns/<runId>/events.jsonl`、存活状态写入 `status.json`（见 [远程回合生命周期与传输解耦](2026-12-19-ssh-remote-turn-transport-decoupling.zh.md)）；跟随器丢失绝不会杀掉回合。

启动器生成 0700 临时 patch 文件（退出时清理）并按序传给 `dsh --profile sdk-preset`：先 `profiles/headless/cordis.patch.yml`（继承原有 headless 运行使用的模型目录与 MCP client 行），再 `model.yml`（`agent-default-model`）、`preset-default.yml`（指定 `agentPreset` 时设置 `agent-preset-registry.config.default`，用于新会话）、`permission.yml`（设置 `permission.defaultPreset` 并完整保留三个预设定义，用于新会话），以及本机安装 `dsh-liangshen` 时的 `preset-liangshen.yml`（在 profile `node_modules` 或共享 `profiles/node_modules` 下查找其包入口，以独立行 id `dsh-ssh-preset-liangshen` 加载，使其声明始终在子进程宿主平面注册，与 GUI profile 一致）。由于本机装有 `liangshen` 包时就始终加载其声明，即使调用方省略 `agentPreset`，恢复日志记录了 `liangshen` 的会话也能正常挂载。

启动器遵守 DSH 插件版本门禁而不绕过它：当 `dsh-liangshen` 声明 `pkg.dsh.engines.dsh` 时，`chooseDshBin` 按顺序对候选二进制（配置的 `dshBin` 或 PATH 上的 `dsh` 项，随后是 macOS `/Applications` 与 `~/Applications` 下的官方桌面应用 CLI）执行 `--version`，用 `satisfiesDshVersionRange`（与 node-semver 的 `satisfies(version, range, { includePrerelease: true })` 在预发布 hyphen 上下界、部分上界与逗号处理上差分对齐，同时保持函数体完全自包含）选出第一个满足范围的二进制，全部不满足时抛出明确的结构化错误。随后通过子进程 stdio 讲换行分帧的 JSON-RPC 2.0：先发 `initialize`（`approvalRequests: true`；对 `approval/request` 仅在 `danger-full-access` 时答 `allowed-once`、其余答 `rejected`，对 `user-question/ask` 答 `cancelled: true`，保证无人值守回合绝不卡在审批或问答上）；已有会话发 `session/resume`（带 `permissionMode`），由 `sdk-jsonrpc-server` 在 `setup` 中原生执行 `presets.mount(agentCtx, presets.presetForSession(agent.session))`，不改动会话日志里的 `agent-preset/selected`；再发 `session/prompt`（原生文本与 `{ type: 'image', data, mimeType, name? }` 块）和 `session/wait`（利用其「会话通知先于响应到达」的保证）。启动器只为目标会话输出与 `parseHeadlessEventLine` 兼容的 NDJSON（`session`、`thinking`、`text`、`tool_call`、`tool_result`、`final`，失败时为 `error`），随后请求 `shutdown` 并有界回收子进程组。`session/prompt` 成功后紧跟 `prompt_accepted`；使用 `awaitRemoteAccept` 的镜像回合只在该准入点发出 `turn_started`，因此图片或提示词在预接受阶段失败时不会误报成功，并保留 receipt 供重试。接受回调同时核对取消标记、abort 与 active run 身份，超时或取消后迟到的准入不会删除保留的 receipt。

客户端这边，发送失败仍把草稿文本与图片回填供重试，`applySnapshotPage` 在后台 watch 的 `snapshot` 帧中保留发送类 `active.error`，直到回合成功完成、新发送、主动刷新或手动关闭将其清除；成功的 snapshot/delta 帧与 watching 状态会自动清除已经恢复的读取错误。`active.errorSource` 把每类错误归属到单一展示面：读取与订阅失败留在带重试操作的时间线，并抑制空会话占位文案；发送、上传、排队与活动回合传输失败只由 `RemoteComposer` 通过 `controller.clearError()` 在输入框胶囊正上方渲染为可关闭的 `role="alert"` 错误提示条。

detached 回合的取消与存活判定改为核对进程身份而非只依赖 `kill(pid, 0)` 和裸 PID 列表：runner 写入的 `status.json` 记录 `pidStart`/`childStart`（`/proc/<pid>/stat` 最后一个 `)` 后按空白分隔取第 20 项，即 field 22 starttime），`ACTIVE_RUNS`/`CANCEL` 在 `pidStart` 存在时要求当前启动签名一致才判活或发信号（无该字段的旧夹具回落原 `pidAlive`），PID 被复用时绝不发信号。`CANCEL` 在 `childPid` 存活时真实发送 `SIGTERM` 成功后才记入 `signalled`，并在 1200ms 等待之后再次复核进程启动标识才发 `SIGKILL`。为关闭 `status.json` 落盘前的启动早取消竞态，按 `sessionId` 取消会在 `$DSH_HOME/dsh-ssh-turns/` 下写 0600 会话早取消标记 `session-cancels/<sha256(sessionId)>.json`（目录 0700、tmp+rename 原子写），即使 `status.json` 尚未生成也持久化；launcher/bootstrap 启动时在检查 `cancel.json` 的位置同步检查它，若匹配 `sessionId` 且 `requestedAt >= START_MS - 5000` 则消费删除标记并以 130 退出而不执行 prompt（一次性消费保证同会话后续新回合不被旧标记误杀；超出时间窗的旧标记删除放行，超 24 小时的标记顺带清理）。`CANCEL` stdout 保留 `ok` 和 `signalled` 并新增 `markerWritten` 布尔（成功写入会话或 runId 取消标记时为 true）；`manager.ts` 的 `signalDetachedTurns` 在 `signalled` 为空时把 `markerWritten === true` 计为 1，使取消已被持久接受时 `cancelDetachedSession` 返回 true。相关事实另见 [ssh-persistent-remote-worker](../architecture/2026-12-18-ssh-persistent-remote-worker.zh.md)。

## Alternatives considered

在 `dsh-headless` one-shot 进程里 monkey-patch `agentPresets.presetForSession`、`sessionQuery.observeSession` 与 `agents.resume`，骗过 `preset !== null` 检查并在 `setup` 中挂载预设：否决，因为它依赖内部服务实例与 Cordis traceable proxy 细节、偏离上游 runner 的接管契约，且仍无法提供 `liangshen` 这类预设需要的宿主平面服务（子代理、目标、压缩、PTC 运行时依赖）。改用 `sdk-preset` 则直接复用上游组合与公开线缆协议。

给 `dsh-headless` 传 `--patch` 并在接管前改写或追加 `agentPreset: null` 事件到会话日志：否决，改写用户会话历史会改变 GUI 中的预设状态并带来日志/投影损坏风险。`sdk-preset` 恢复会话保留日志中的 `agentPreset` 并原生挂载。

通过版本豁免补丁或参数绕过加载器的 `engines.dsh` 版本门禁，让旧 CLI 强载新版 `liangshen`：否决，DSH 明确警告这可能导致崩溃或数据损坏，且豁免是按 profile 持久化的状态。改为选择满足 `engines.dsh` 的候选 `dsh` 二进制以保留安全门禁。

保留旧的 headless 文本启动器、图片 pre-step 插件启动器与 `preset-overlay.ts` 作为并行回退：否决，维护两套图片与预设语义各异的非桥回退违背最小归属原则；所有非桥回合统一走一条原生 JSON-RPC 路径。

## Consequences

非桥远程回合在 `sdk-preset`（官方 SDK 服务端组合）下运行，能恢复或新建带记录/指定预设（含 `liangshen`）的会话，具备原生图片准入、运行时 skill 识别、来自 `headless` profile 配置的宿主 MCP 工具与干净的 `completed`/`error` 回合结果。当拥有会话的 GUI 宿主未运行时，回合仍在该 GUI 进程之外执行；插话（`stream: false, mode: steer`）仍需要宿主桥，桥不在时返回明确且可见的错误。

在本机预设插件要求的 DSH 版本高于 PATH `dsh` 的主机上，非桥回合会在每回合一次的 `--version` 探测后选择兼容二进制（例如 macOS 的 `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`）；找不到兼容二进制时立即以可操作的错误信息失败，并在输入框上方可见。非 `danger-full-access` 模式下的审批请求与无人值守问答在非桥回合中直接拒绝/取消，不会无限等待。

本决策更新了 [远端宿主回合桥与输入框排队/插话](../feature/2026-12-18-remote-host-turn-bridge-and-composer-queue.zh.md) 与 [远端会话图片、宿主技能与实时侧栏刷新](../feature/2026-12-18-remote-session-images-skills-and-refresh.zh.md) 中关于非桥回退的事实描述；宿主桥可用时仍是首选路径。

## Testing

`tests/remote-turn-launcher.spec.ts` 用 stdio JSON-RPC 假 `dsh` 二进制驱动生成的 shell 命令，验证 `--profile sdk-preset` 参数、patch 顺序与清理、会话恢复与 `permissionMode`、事件映射与无关会话过滤、上游错误传递、跳过 PATH 上过旧 `dsh` 选择兼容运行时、无运行时满足 `engines.dsh` 时的明确报错、新会话纯图片原生内容块以及 `approval/request` 往返。manager、routes 与 UI 测试套件覆盖桥回退选择、模型/图片 stdin 载荷、草稿回填、`snapshot` 帧下的错误保留、手动关闭，以及 DNS 读取失败只显示一个错误面、不出现假空会话状态，并在后续成功 snapshot 后自动恢复。在 macOS 真实 SSH 环境中针对隔离 `DSH_HOME` 会话副本执行 `liangshen` 端到端验证达到 `ok: true`。
