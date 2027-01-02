# AGENTS.md - dsh-win-bash

DSH web GUI 插件 dsh-win-bash。包级规则：只写本包特有约定，不重复根 AGENTS.md 与
packages/AGENTS.md 的全局/包级规则。

## 本包要点

- **宿主与浏览器半区分层**：宿主半区是 `src/index.ts` 与 `src/shell.ts`、`src/tool.ts`、
  `src/background.ts`、`src/protocol.ts`、`src/runtime.ts`、`src/integrity.ts`、
  `src/config.ts`，以及 `src/dsh-home.ts`（sync-shared 生成的同步副本，禁止手改）。
  `src/client/` 只注册 `win_bash` 的 keyed `tool.call.toolview` 工具卡片，并以官方
  `DisclosureRow` / `TerminalBlock` 展示命令、状态、退出码与输出；它是纯展示层，不参与
  执行、参数、持久 shell、后台任务、载荷完整性或 `replacePwsh` 判定。新增客户端代码必须
  留在 `src/client/`，`dsh.client` 仅声明该半区所需的注入。
- **可用性只跟随平台、载荷与配置**：`apply()` 在随包载荷通过 `prepareRuntime` 校验、
  配置经 `resolveConfig` 通过之后，直接 `registerWinBash` 注册工具；不查询任何 agent-preset
  注册表，也不要求 dsh-liangshen 插件行或预设处于启用/声明状态。平台不支持（非 Windows x64）
  或载荷校验失败即拒绝挂载，配置非法即抛错。
- **注册失败被捕获记 error，不逃逸**：`apply()` 同步注册；工具注册失败经 try/catch 捕获并
  记 error 日志，不得从 apply 逃逸成未处理拒绝、拖垮宿主启动。`registerWinBash` 内部经
  `ctx.effect` 持有工具注册与 shell 生命周期，卸载时先注销工具再 `disposeAll` 回收 shell，
  不留注册泄漏。
- **遗留配置键被忽略**：旧 profile 行若仍带 `syncWithLiangShen`，schema 不再声明该键，
  `resolveConfig` 忽略它且不抛错，工具照常注册。
- **工具名固定 `win_bash`，行 id 固定 `dsh-win-bash`**，且行的 `name` 恰好等于包名。
  改名会撞上宿主自带的 `bash`/`pwsh` 行，或让 loader 静默丢弃同行 id 的其它行
  （见 packages/AGENTS.md 的行 id 纪律）。
- **随包载荷不许回退**：shell 只按绝对路径从校验过的载荷树解析，绝不查 `PATH`。
  任何「顺手用系统 Git 的 bash」的改动都违反本包存在的理由。
- **运行时那棵树必须在包外**：`prepareRuntime` 先校验包内 `runtime/win32-x64`，再把副本
  发布到 `$DSH_HOME/win-bash/runtime/<载荷键>`（键 = 清单里 path 与摘要的摘要），并从
  该副本 spawn。常驻 bash 一旦跑在包目录里，pnpm 覆盖安装时的 rename 就会失败
  （`ERR_PNPM_EPERM`），更新与卸载都得先停宿主——这正是本包不能退回包内执行的原因。
  副本按内容寻址：只改 JavaScript 的发布复用已有副本，校验不过的副本先重建再运行——
  但「复用」还必须先通过强制性完整性标签核验，见下一条，哈希命中本身不再足够。
  缓存写不出来或没有安全候选根时降级为已校验的包内树并 warn，**不得**因此拒绝挂载（那是
  可用性倒退，不是安全边界）；载荷校验失败仍然是硬拒绝。`resolveRuntime` 仍是「只解析
  包内树」的入口，供载荷审计与测试使用。
- **载荷完整性是挂载前置条件**：工具注册之前先跑 `prepareRuntime`（校验整份
  `checksums.sha256`，且校验的是即将运行的那棵树）；改载荷必须重算清单，否则挂载会被拒绝。
  `PROVENANCE.md` 是载荷的唯一事实源（上游 URL、摘要、裁剪规则、许可证对照）。
- **安全元数据与字节同样必须核验**：Windows 强制性完整性标签在 SACL 里，Node 的 fs 读不到，
  `src/integrity.ts` 用 `%SystemRoot%\System32\icacls.exe <path> /save` 输出的语言无关
  SDDL（UTF-16LE）判定 `(ML;...;LW)` / `S-1-16-<低于 8192>`。Medium runner 从带 Low 标签的
  映像起进程会得到 Low 进程，写不了普通 Medium 工作区；字节与哈希完全相同也照样出错，所以
  `cacheReady` 的哈希命中**不是**可复用判据。`prepareRuntime` 在复用前、发布前、发布后
  三处核验整条现存祖先链与 `bash.exe`：Low/Untrusted 的树不复用、不发布、不执行；无法读取
  标签（`unknown`）也不当作已核验。这是每次挂载都跑的通用机制，不是对某个 payload-key
  目录的一次性修补，因此重启/更新不会靠哈希匹配继续复用旧 Low 缓存。
- **Low 树的替代位置必须仍在包外**：候选根按 `cacheRoot()`（DSH home，保留 #1996 与探针
  隔离）→ `isolatedCacheRoot()`（每用户 AppData/缓存目录，末段由 `DSH_HOME` 摘要派生，
  隔离宿主仍各得一份）顺序尝试。旧 Low 缓存以「弃用」完成迁移，不改写用户目录的标签、不
  要求管理员、不改 workspace 标签或全局 sandbox-policy。`DSH_WIN_BASH_RUNTIME_HOME` 可覆盖
  隔离根父目录。所有根都写不出来或不可核验时，沿用既有规则降级到已校验的包内树并 warn
  （明确写出 `ERR_PNPM_EPERM` 代价）；只有连包内 `bash.exe` 也确证 Low 才以
  `unsafe-integrity` 硬拒绝挂载并指明 pwsh 退路，绝不静默启动一个写不了工作区的 shell。
  挂载级拒绝不会调用 `registerWinBash`，因此 `installPwshReplacement` 不安装、pwsh 保留，
  `servingVerdict` 无需为它增加第三条会话级拒绝理由。
- **受限会话拒绝不放宽**：`src/tool.ts` 的 `assertUnconfined` 与 `tests/sandbox-mode.spec.ts`
  契约保持原样；完整性核验只在挂载期选树，不参与会话模式判定。
- **帧协议改动必须带协议单测**：`src/protocol.ts` 的 heredoc 框架决定了「命令语法错误不会
  卡死 shell」这一核心保证；`tests/protocol.spec.ts` 的 fixture 必须按 bash 实际写出的字节构造。
- **恢复策略对外可见**：shell 退出、超时、中止、空闲回收都会销毁该 shell，且必须在下一次调用的结果或错误里
  说明状态已丢失；不得静默换壳。
- **空闲回收只针对空闲 shell**：每次调用开始（包括排队时）取消旧计时器，同一 owner 的最后一条命令
  结束后才重新计时；回调必须核对登记记录身份，防止已清除但已排队的旧回调提前杀掉续用的 shell。
  `idleTimeoutMs` 默认 600000，0 表示关闭；到期回收托管进程范围，下一次结果或错误携带一次性状态丢失提示。
- **截断事实属于模型可见契约**：`src/shell.ts` 算出的 `stdoutTruncated`/`stderrTruncated`/
  `stdoutLostHead`/`stderrLostHead`/`frameOverflow`/spill 路径必须在 `src/tool.ts` 的
  `output.schema` 里声明，并由 `renderResult` 写进模型读到的文本。可见文本是流的**尾部**，
  开头可能从一个半行开始；没有这条提示，模型无法把被截断的结果和本来就短的结果区分开。
- **后台任务必须拥有自己的进程**（`src/background.ts`）：会话的持久 shell 位于 subprocess
  provider 的托管进程范围内，销毁该范围会杀掉其中所有存活进程，所以壳内 `&` 起的任务会随壳
  而死。后台一律走独立 pinned 进程 + `ctx.jobs` 注册，输出经 registry 的 pull 源（
  `handle.collected.*.readFrom`），不得自行无界缓冲。
- **每个 shell 都必须在严格嵌套 Job 内**（`src/win32-job.ts`、`src/handshake.ts`）：DSH
  外层 Job 带 `JOB_OBJECT_LIMIT_BREAKAWAY_OK`，MSYS2 会给派生的原生子进程加
  `CREATE_BREAKAWAY_FROM_JOB`，所以前台与后台 bash 都必须根据握手返回的
  `/proc/$$/winpid` 放进只设 `KILL_ON_JOB_CLOSE`、不含 `BREAKAWAY_OK` 的内层 Job，且在分配
  完成前不得向 stdin 写用户命令。Job 句柄由插件持有，并在直接进程退出、销毁、启动失败、取消与
  结算时关闭；创建或分配失败必须以 `job-containment-failed` 拒绝该 shell 并指向 `pwsh`，
  不得降级成无约束运行。后台握手帧不得进入 job 输出；新增任何 spawn 路径都要走同一套约束。
  `koffi` 是该 Win32 调用的运行时依赖，不许改成可选导入或去掉固定版本。
- **`ctx.jobs` 只做结构化镜像**：本包不依赖 `@deepseek-ai/dsh-jobs`，
  只用 `src/background.ts` 头部抄录的公开签名。组合没有该服务时**诚实拒绝**
  （`BACKGROUND_UNAVAILABLE`），绝不静默退化到前台执行——那会让调用方等到命令结束，
  然后随那个 shell 一起死。`enableRunInBackground` 与「是否有 registry」共同决定该参数是否
  被声明：声明一个部署无法兑现的能力，就是在教模型错的事实。
- **本工具只支持 `danger-full-access`，且这是声明而不是限制实现**：任何其他模式在任何
  进程启动之前以 `SANDBOX_UNSUPPORTED` 拒绝（`src/tool.ts` 的 `assertUnconfined`）。
  **不要**为了「支持受限」把 `confine()` 重新接回来——受限下这个载荷起不来，接回来只会
  得到一个每条命令都死在 main 之前的 shell，并让工具声称一个从未拦住任何命令的边界。
  契约由 `tests/sandbox-mode.spec.ts` 钉住，前台与后台两条路径都在内。
- **策略读必须带上调用会话**：`sandboxPolicy.resolve({ session })`。会话自身的
  `sandbox/mode` 优先于部署默认；不带会话去读，用户已限制的会话就会经由部署默认摸到这个
  shell。`tests/sandbox-mode.spec.ts` 有一条用例专门钉这个（部署默认 full-access + 会话
  覆盖 read-only → 必须被拒）。
- **回退契约：win_bash 是首选 shell，不是唯一 shell**。凡是它服务不了的场合，都必须有一条
  通往该平台原生 shell 工具的可见退路，两层都要守：
  ① **能力层**——pwsh 的撤下必须跟随「win_bash 是否真能服务这个会话」，而不是「是否已
  挂载」。`src/pwsh-replacement.ts` 的 `servingVerdict` 是唯一的判定点，它必须覆盖 win_bash
  的**每一条**拒绝理由，目前两条：会话模式不是 `danger-full-access`；以及**会话没有工作
  目录**（`SessionHeader.cwd` 在 SDK 里是可选的，而 `tool.ts` 会因此拒绝——只看模式会漏掉
  这条，会话读作 full-access 却一条命令都跑不了）。判定为 `unknown`（读不到策略服务、
  无会话、`resolve` 抛错、模式不在词表内）时与 `refuses` 同样处理，绝不撤下。
  漏掉任一条 = 会话既看不到 pwsh 又用不了 win_bash，一个 shell 都没有。
  策略读取的时序同样属于这一层（#2096）：`sandboxPolicy` 在冷启动时可能晚于本行注册，
  所以每次评估现取、不在挂载时缓存，并通过 `ctx.inject(['sandboxPolicy'], ...)`
  （已显式传入 `options.policy` 时跳过）在服务到达、替换与移除时重评所有会话；模式
  重评直接监听全局 `session/event`（`{ global: true }`），宿主先提交日志并由
  `sessionData` 的前置监听器折叠完 `sandbox/mode` 状态后才同步派发该事件，因此
  监听器内当场读到新模式，无需微任务延迟。
  ② **消息层**——每一条模型可见的拒绝/失败（`SANDBOX_UNSUPPORTED`、
  `BACKGROUND_UNAVAILABLE`、无策略服务、`ShellUnavailableError` 的握手类）都必须指明退路
  （`src/shell.ts` 的 `NATIVE_FALLBACK_HINT`），否则模型会反复重试一个不会恢复的 shell。
  Windows 上原生 shell 是 `pwsh`：写「bash/pwsh」是错的，宿主在 Windows 上只有 pwsh。
- **已测得的载荷边界：受限模式下 MSYS 载荷根本起不来**。win32 x64 / Windows 10.0.26200 上，
  `bash.exe`/`sh.exe`/`dash.exe`/`echo.exe` 在 restricted token 下都在 main 之前死亡：
  `NtCreateDirectoryObject(\BaseNamedObjects\msys-2.0S5-<hash>): 0xC0000022`，退出码
  3221225794（0xC0000142）；系统 Git for Windows 同样失败（`couldn't create signal pipe,
  Win32 error 5`），故这是 MSYS/Cygwin 运行时对受限令牌的要求，不是本包裁剪造成的。
  `cmd.exe`/`node.exe`/`powershell.exe` 在同一 runner 下均正常，所以 runner 与本包的 argv
  接线是好的，**未证的是受限模式下任何 bash 命令**。这条事实不得被写成「已通过」。
- **不要为「受限支持」重造被删掉的验证**：`tests/confinement.spec.ts` 与
  `tests/confinement-live.spec.ts` 曾验证「spawn 的是 confine() 返回的受限 argv」，随受限
  支持一起删除。若将来真要在受限下服务会话，前提是先解决 MSYS 在受限令牌下起不来这件事
  （上游 `dsh-sandbox-windows-acl` 的令牌/SID 列表），再重建那两条验证；在那之前任何
  「受限已验证」的说法都是错的。

## 提交前检查

```sh
pnpm --filter @linxin666/dsh-win-bash typecheck
pnpm --filter @linxin666/dsh-win-bash test
pnpm --filter @linxin666/dsh-win-bash build
```

改动了受限路径或本包文档时，另跑：

```sh
pnpm test:standards    # 新增测试的 BDD/Given-When-Then/无 sleep 纪律
pnpm docs:check        # owning note 及其 zh/i18n 侧车一致
```
