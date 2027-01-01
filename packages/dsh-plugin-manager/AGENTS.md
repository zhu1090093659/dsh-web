# AGENTS.md — dsh-plugin-manager

DSH web GUI plugin dsh-plugin-manager. 包级规则：只写本包特有约定，不重复根 AGENTS.md 与
packages/AGENTS.md 的全局/包级规则。

## 本包要点

- 本包向官方「插件」面板（`main` 面板 id `plugins`）声明的 `plugins.detail.section` 席位贡献
  一个「检查更新」区块（id `family-update-check`，order 30），只渲染在已安装组合包的页面上；
  当官方页面已在详情页渲染原生版本检查区（`[data-plugin-versions]`，0.2.3-alpha.2+）时，本区块自动退让以避免重复 UI（仅在该包存在本地已忽略版本时保留一条精简的「恢复更新」提示条）；非 registry 来源或缺少原生版本区时完整保留兜底检查更新能力。
  它不拥有自己的设置分区——组合包的安装/卸载与单包版本管理由官方页面负责，
  本包补齐官方页面没有的列表级批量检查/更新、按版本忽略、宿主重启、内置插件启停开关与 Agent 预设展示。
  该席位是官方 list 槽，类型由官方页面运行时声明；本包在 `PluginUpdatePatch.tsx` 内以同形
  `declare module` 重新声明（跨包禁止 value import，与家族卡片复用
  `plugins.bundle.config` 的做法一致）。宿主交付的 `PluginPageSubject`（`bundle` / `row` /
  `item`）是契约观察，不是 import。
  Alpha 上 `plugins.detail.section`（list，`{ subject }`）与 `plugins.section.detail`（keyed，`key = section.id`，owner 含 `entryId` 与 `selectEntry`）是两个并存的槽，**不得互相替代**：`PluginUpdatePatch` 只留在 `plugins.detail.section`。
- **插件页只贡献两个官方 `plugins.tab` 页签**：`builtin-plugins`（order 20）与 `agent-presets`（order 30）分别渲染内置插件与 Agent 预设视图。顶部页签已覆盖这两个入口，不要另行注册 `pluginSections` 分组、`plugins.section.detail` 详情或同名侧栏项。`plugins.item.preview` 是官方 `plugins.item` 内置项 hero 的 16:9 预览槽（本包无 `plugins.item` 注册，禁止强塞）。
- **行 id 不与官方行重叠，`name` 保持恰好等于包名**：本包独立安装的行 id 是
  `ui-plugin-manager-update-check`；官方 `@deepseek-ai/dsh-web-app` 的 `ui-plugin-manager`
  归官方插件页（唯一注册 `sidebar.panellist` 的半区），两行必须并存——loader 同 id 后来者胜
  且不报错，重叠时侧栏「插件」入口与整个插件管理页静默消失（#1794）。行的 `name` 必须恰好是
  `@linxin666/dsh-client-ui-plugin-manager`：`dsh-client-modules` 只把浏览器半区挂在说明符等于
  包名的那一行上，改成家族子路径只挂 host 半区。host 半区的 cordis 插件名（`src/index.ts`）与
  行 id 同名，`LOCKED_ENTRY_IDS` 同时收录该独立行 id 与家族行 `web-ui-plugin-manager`；本包
  不变量由 `tests/bundle-row-id.spec.ts` 固定。聚合侧的家族行 id 与子路径 `plugin-manager` 由聚合
  清单的 `familyIds:` 映射钉住，不随本包独立行改名（见 dsh-web-all/AGENTS.md）。
- **列表级工具条按官方页面结构选择落点**：官方「插件」页没有为批量更新声明槽位，
  `plugins.tab` 承载整页内容，不能替代即时的检查/pending 入口。分栏导航布局
  （0.3.0-rc.4+，`[data-plugin-panel] [data-plugin-toolbar]`）把工具条前置到官方页头工具条最前，
  位于官方「刷新」「添加插件」左侧；页面重建后若顺序漂移必须重新 `prepend`。自绘按钮对齐官方
  sm 外框控件：32px 高、8px 圆角、13px/20px 字号行高、72px 最小宽度，工具条间距 12px。
  分组列表布局继续插进 `[data-plugin-group="bundles"]` 的首个标题元素。`toolbarSeat()`
  兼容两种结构，并用共享的 `body-mutations.ts`（sync-shared 副本，勿手改）在页面重绘或切走时
  自动挪位、摘除；容器自持 React root，不改写官方节点，重复 apply 通过
  `TOOLBAR_MOUNT_SELECTOR` 去重。新版落点标 `data-dsh-plugin-manager-seat="official-toolbar"`，
  由 `.mount` 取消旧标题布局的自动外边距。
- **内置插件管理走官方 `plugins.tab` 槽位**：注册 id `builtin-plugins`（order 20），标签复用
  `builtinGroup` 文案。`BuiltinPluginsTab` 用 `useSyncExternalStore` 订阅 `native-faces.ts`
  的远端快照，再把 `remote` 交给既有 `BuiltinPlugins`；标签页外观、切换与语言更新由官方页面负责，
  不要再添加 DOM 底部挂载。新版官方页原生展示的是策划过的内置项，本包内置插件标签页继续提供完整
  Loader 清单（含归属行）与搜索分页，插件用响应式卡片网格。页容量由
  `adaptiveBuiltinPageSize(columns, rowHeight, rowGap, viewportHeight)` 从实测网格计算：保留 20 项
  底线，空间足够时按 `floor((viewportHeight - 222) / (rowHeight + rowGap)) * columns` 扩为整行，
  不写视口断点；`ResizeObserver` 观察列宽/首行高度，`window.resize` 处理高度变化，`pageSize`
  变化重置到第 1 页。
- **Agent 预设独立成官方 `plugins.tab` 页签**：注册 id `agent-presets`（order 30），标签复用
  `presetGroup` 文案；`AgentPresetsTab` 同样订阅远端快照并渲染只读主从工作区：左侧按默认项优先
  列模式及启用比例，右侧随选择显示该模式的插件卡片、模块/行标识和状态（已开启、已关闭、条件启用
  及表达式），不提供启停开关。`BuiltinPlugins` 的 `view` 支持 `plugins` / `presets`，两者的
  状态与失败文案分开，不再把预设塞在插件清单下方。官方 SDK 的类型声明若尚未列出 `plugins.tab`，
  保留 `BuiltinPlugins.tsx` 内的运行时契约声明，禁止引入宿主源码。
- **内置插件按官方目录做只读浏览分类**：`builtinCategoryOf` 仅凭 entryId/moduleName 归类为工具、会话、
  模型、数据、界面、运行时或其他；`BuiltinPlugins` 在此基础上叠加启用/停用状态计数。左栏是过滤视图，
  不修改行、归属或官方状态；分类切换与搜索共同过滤后才分页，空分类有独立提示。不要把这套分类做成
  第二个已安装组合包页签，否则与官方「我的」重复。
- **两个主从视图共用贴左几何**：CSS Modules 会把命名容器查询改写成本地名，必须用
  `@container (min-width: 760px)` 查询最近官方 `plugin-page` 容器。`.builtinGroup` 与
  `.presetWorkspace` 借 `100cqw + 2 * inset` 全宽公式和负水平外边距占满主区域并抵消顶部 20px；
  左栏均固定 220–240px、贴主区域左缘并带分隔线，右栏在余列居中且最宽 1520px。内置网格基准列宽
  240px、宽容器 260px，以保持 1280 三列、宽屏五列；`@container (min-width:1040px)` 只负责该列宽
  与预设行间距。不要把内置页塞回居中 960/1720px 画布；窄屏改为单列与横向分类。
- **Agent 预设沿用官方详情的主从几何**：`@container (min-width: 760px)` 下
  `.presetWorkspace:has(.presetLayout)` 借官方 `100cqw + 2 * inset` 全宽公式和负水平外边距占满
  主区域，上移 20px 抵消页签上内边距；左栏固定 240px、贴主区域左缘并带分隔线，`sticky` 于
  top 52px；右侧明细 `width: calc(100% - 48px)`、`max-width: 1520px` 在余列居中。不要把它
  塞回居中宽画布；官方 `.tabPanel` 的 960px 上限保持不动，窄于阈值或移动端沿用堆叠。
- **内置插件启停只走官方远端，不自建白名单**：内置插件行的启停开关必须调用官方 `pluginManager` 远端的
  `setPluginEnabled`，写入 profile 补丁层并热应用（带 HMR 的 profile 无需重启）。只读状态严格沿用官方
  manager 判定（`management-required` 与 `unaddressable` 锁）并显示锁原因，前端与 host 不得自建启停白名单；
  操作被接受后界面重新读取 Loader 确认状态（不相信返回值），失败按官方返回的 `error.code` 展示文案。
  「Agent 预设」页签因组合决定行状态而保持只读，不提供开关。
- **批量更新策略放 core，不放 host**：`src/core/updates.ts` 是唯一策略源——只更新第三方
  （非 `@deepseek-ai/`）且 `compatible !== false` 的行；官方包随 DSH 本体升级，绝不批量改写。
  单页区块（`plugins.detail.section`）仍可对官方包做单包更新，那是用户逐条确认的动作。
- **忽略更新按精确版本**：`src/core/updates.ts` 以插件 id + `latest` 判定，列表面板与单页区块共用；`src/client/ignored-updates.ts` 负责浏览器本地持久化并容忍存储失败。忽略行必须可恢复，批量队列只取未忽略且兼容的行。
- **重启五态，禁止臆造命令行**：`src/host/restart.ts` 判定并回传实际模式——`relaunch`
  （终端启动：detached helper 等旧进程退出后重放本进程自身的 execPath + argv，剔除
  `--inspect*`）、`shell`（打包桌面**且**外壳显式声明 `DSH_SHELL_RESTARTS_HOST=1`：只退出，由外壳重新拉起）、
  `desktop`（打包桌面且壳未声明重启保证，但本机启动事实可证明：外部 detached 助手先停宿主再停主进程并重开应用，见下条）、
  `systemd`（宿主从自身的 `/proc/self/cgroup` + `INVOCATION_ID` 认出所属 systemd 用户 unit，请
  systemd 执行 `systemctl --user restart <unit>`，由 systemd 停旧起新）、`manual`
  （无终端且非 systemd 用户服务，或桌面启动事实不可证明：不退出，界面提示手动重启）。检测只认
  「可证明」的 systemd 用户服务：`INVOCATION_ID` 存在、cgroup 末段是 `*.service`、路径在
  `/user.slice/` 下、`$XDG_RUNTIME_DIR/systemd/private` 存在；system scope 与其它受监督启动一律维持
  `manual`。顺序约束：systemd 模式下必须先应答 202 再发重启请求（systemd 的 stop job 在请求入队即开始），
  失败只写 `$DSH_HOME/logs/plugin-manager-restart.log`，宿主继续服务。判定是 `planRestart`
  （纯逻辑，`fileExists`/`pid`/`ppid`/`platform` 可注入），执行是 `performRestart`
  （`relaunch`/`desktop` 的 helper 起不来时降级为 `manual` 而不是让进程白白退出）。新增重启路径前先确认宿主真的能重启，不要把「重启」做成静默失败。
- **重启路由必须按方法区分**：`GET /api/plugin-manager/restart` 只读方案（无副作用），wire
  形状为 `{ restart: { mode, unit? } }`，确认面板对 systemd 会写明将要重启的 unit 名；`POST`
  才执行，应答 `{ restart: { mode } }`，其他方法 405。缺了这道守卫时，一个普通 GET（浏览器预取、
  直接输入 URL、误探测）就能停掉正在运行的宿主并弹出桌面外壳的崩溃恢复对话框（2026-09-30 实证）。
  界面必须先读方案再确认：确认面板写的后果必须与 `POST` 实际产生的后果一致。
- **桌面壳未声明重启保证时走整机重拉，宿主绝不自行退出**：打包桌面（`0.4.1-alpha.1` 实证）的
  `dshDesktop` preload（`createProductApi`）只暴露文件、浏览器、设备信息、快捷键与 `updates`
  （`channels`/`status`/`open`/`subscribe`），没有重启宿主或重拉主进程的 IPC；「重启应用与 Host」菜单只在
  `development` 模式挂载；宿主单独退出会被壳 `fail("dsh desktop host stopped")` 送进 `reportFatal`
  崩溃报告与恢复对话框。因此 `DSH_SHELL_RESTARTS_HOST=1` 优先走 `shell`；否则 `planDesktopRelaunch`
  在 `pid`/`ppid` 均为大于 1 且不同的安全整数、且平台启动事实存在时返回 `desktop`：macOS 要求 `execPath` 匹配
  `.app/Contents/MacOS/...` 且 `.app` 目录与 `/usr/bin/open` 存在（`/usr/bin/open <bundle>`），Linux 优先 `APPIMAGE`
  其次存在的绝对 `execPath`，Windows 用存在的绝对 `execPath`；缺任一条件回退 `manual`（只渲染「取消」）。
  `desktop` 由 `startDesktopRelaunchHelper` 起独立 detached 进程（`process.execPath -e` +
  `ELECTRON_RUN_AS_NODE=1`、`unref`、`cwd` 为 `os.tmpdir()`），宿主自身不调用 `exit()`：助手先等 900ms 让 202 送达，
  再对宿主发 `SIGTERM` 走优雅停机（15 秒未退升级 `SIGKILL`），宿主退出后再停主进程（先 `SIGTERM`、1.5 秒未退升级
  `SIGKILL`，绕开壳 `before-quit` 交互确认且宿主此时已落盘），最后以剥除 `ELECTRON_RUN_AS_NODE` 的环境调 launcher
  重开应用（最多重试 3 次），日志追加到 `$DSH_HOME/logs/plugin-manager-restart.log`。助手拒绝 `<=1`、相等或指向自身的
  PID 及超过 60 秒的陈旧请求；同一网关实例已派发 `desktop` 后重复 `POST` 直接回 202 幂等返回。见
  [桌面自动重启记录](../../.agents/notes/implemented/bug-fix/2026-12-30-plugin-manager-desktop-auto-restart.md)。
- **双通道纪律**：运行时探测官方 `/plugin-installer` 通道，存在（DSHCode / 1.0.4
  checkout web）则全部走官方 RPC（单一写入器 = 官方安装器）；不存在（npm 发布的官方
  web）则走本包 host 半区的 loopback HTTP 网关——安装/卸载 spawn 官方 `dsh plugin`
  CLI（仍是唯一写入器），启停写 profile patch 的 `disabled` 覆盖行。
- **应用自有 profile 的更新走官方进程内管理器**：打包桌面启动（`facts.desktop`）里 CLI
  拒绝写该 profile（`dsh plugin --profile desktop …` 直接报错），更新必须经宿主挂载的
  官方 `pluginManager` 服务（`ctx.get('pluginManager')`，契约观察不 import）；其余运行时
  CLI 仍是唯一写入器，两条路径共用同一任务表、SSE 任务事件推送与版本核对。
- **浏览器经网关 SSE 推送等待任务，不轮询 HTTP `/status`**：`POST /install`、`/update`、
  `/updates` 返回 `jobId` 后，客户端用原生 `EventSource` 订阅本机 loopback 路由
  `GET /api/plugin-manager/events?job=<jobId>`（与既有网关路由一样过 `isLoopbackRequest` 与宿主默认
  authenticated 门禁）；网关 `CliGateway.subscribe` 在批量行切换与 `retainFinished` 时发布快照，
  路由立即发当前快照、终态帧后关闭流，连接断开即退订。官方 alpha.2 的
  `plugin-manager/install-state` / `plugin-manager/update-state`（经 `ctx.remote.$on` 订阅）只推送
  进程内管理器的步骤迁移（`requestId` 键控，无完成终态、CLI 路径不发出、批量 `updateAll` 子任务另有
  子 `requestId`），不能单独结算网关任务，因此只把 `plugin-manager/changed` 远端事件接进 `face.onChange`。
  `PluginManagerService` / `PluginManagerFace` 已移除占位的 `status()` / `failures()`（不再提供
  `gatewayInflight` 假状态或空失败快照），`updateAll(ids, onRow)` 的 `onRow` 游标来自推送帧里首个
  `running` 行的 1 基位置。
- **单条更新只调官方 `updateBundle`，不再自己拼两阶段**：0.2.2-rc.1 起官方管理器自带
  `updateBundle(name, version, { requestId })`——先核验目标（存在、声明 bundle、接受当前 DSH），
  `hmr` 挂载时先移除再安装并沿用原有勾选，安装失败或取消时自己把移除的版本装回。因此
  `runNativeUpdate()` 只剩一次官方调用加两道官方没覆盖的守卫，`installBundle` 后的
  `already-installed` 分支、自建回滚与 `replaceInstalled`/`removeForReplacement` 一并删除；
  运行时没有 `updateBundle`（低于 0.2.2-rc.1）时明确报「没有 updateBundle」而不是退回旧路径。
  `package.json` 的 `dsh.engines.dsh` / peer 下限就是这条前提。见
  [记录](../../.agents/notes/implemented/bug-fix/2026-10-18-plugin-manager-official-update-bundle.md)。
- **官方 `updateBundle` 之外的守卫只有两条**（issue #1905）：① 官方移除会把该包从
  `dsh.profile.bundles` 删掉、重装再追加到末尾，而该数组就是 loader 套用 patch 的层级顺序，
  所以 `restoreBundleIndex()` 必须在更新落地后把包放回原位（成功与失败回滚都要）；② 官方守卫是
  先取消勾选并 reload、**之后**才判定行是否仍有活跃 fiber，因此 `applyNativeUpdate()` 针对这个
  已落盘状态重试一次，第二次仍被拒才用 `setBundleEnabled` 还原选择状态并在错误里点名重启。
  不要把这条重试改成「直接报错」或「循环重试」。
- **批量更新是 host 侧对单条官方原语的串行，不是一个新写入器**：`updateAll()` 只起一个任务，
  按给定顺序逐条跑 `updateBundle`（非应用自有 profile 时逐条跑 CLI），`job.results` 每行带
  `phase` / `targetVersion` / `landed` / `error` / `restartRequired`，`job.current` 是在跑的那行。
  一条被拒**不终止**整批：官方与 CLI 的单条写入本身就带原子性。路由 `POST /api/plugin-manager/updates`
  先按单条同一套规则解析每个 id（`planUpdate()`），解析不了的行以该行错误进任务而不是让请求失败；
  批量任务收尾一律 `done`，失败事实在各行上。见
  [记录](../../.agents/notes/implemented/bug-fix/2026-10-18-plugin-manager-official-update-bundle.md)。
- **官方管理器 resolve 不等于成功**：它的 `change()` 包装器把失败折叠进返回值
  （`application: 'failed'` / `'cancelled'`，附 `error.code` / `error.diagnostic`），而不是
  抛错。原生安装/更新/卸载必须先经 `nativeManagerFailure()` 读该判定再重读 profile，
  否则会把 pnpm 已经拒绝的运行报成「官方插件管理器报告成功，但…未生效」，把真实原因
  （例如 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`）藏起来。判定形状见
  [更新路径记录](../../.agents/notes/implemented/bug-fix/2026-09-26-plugin-manager-app-owned-update-path.md)。
- **CLI 是 Node 脚本时不能用 shebang 直接 spawn**：GUI 启动的宿主（桌面应用）PATH 里没有
  `node`，`#!/usr/bin/env node` 会在 CLI 启动前以 `env: node: No such file or directory`
  （退出码 127）失败。用 CLI 旁的 `node`（npm-global/homebrew 布局），否则用
  `process.execPath` 执行脚本，并把 CLI 所在目录放到子进程 PATH 首位——`dsh plugin`
  转发的 pnpm 就在那里。
- 网关安全：所有 `/api/plugin-manager/*` 路由必须经 `isLoopbackRequest` 门禁；
  set-enabled 写文件走备份 + tmp + rename；不改其它写入器的行（insert 格式行内层
  `disabled` 除外，见 `src/host/rows.ts`）。
- 目录分区：`src/index.ts` host 半区（网关挂载）；`src/host/` 网关实现（profile
  解析、行编辑、CLI 作业、路由）；`src/client/` browser 半区（更新区块 UI、槽位注册、
  双通道封装）；`src/core/` 两侧共享纯逻辑（wire 解析、层 diff、冲突行形状）。
- **启动 profile 解析**：桌面端启动器通过 `runProfile({ profile: 'desktop' })` 启动，
  既不传 `--profile` 也不导出 `DSH_PROFILE`，因此 `resolveProfile()` 除 argv 与环境外
  还必须读宿主发布的 `profileContext`（可选 `ctx.get`）以及启动器 argv 里位置参数携带的
  profile 目录（Electron 会剥掉 exec 开关，故桌面宿主 argv 形如
  `[execPath, dsh-desktop-host/lib/index.js, <dsh>, <profileDir>, …]`）。优先级为显式
  `--profile`、已发布 profile、argv 启动目录、`DSH_PROFILE`、`web` 子命令、桌面端
  持久化选择，别无来源时保持休眠（不猜测 profile）。已发布事实按外来输入处理：名称做
  穿越校验，`dir` 必须为绝对且
  无穿越的路径，`patchPath` 只在等于该 profile 自己的 `cordis.patch.yml` 时接受
  （它是写入目标）；`desktop` 只由启动器事实决定，不由 profile 名称推断。详见
  [Agent Note](../../.agents/notes/implemented/bug-fix/2026-09-26-plugin-manager-desktop-launch-profile.md)。
- wire 形状镜像官方 `ui-settings-plugin-installer` 的协议（DSH 源码 checkout），是
  契约观察而非 import；形状变化时更新 `src/core/protocol.ts` 与测试。
- 已随「插件管理」Tab 移除的能力（`src/core/repair.ts`、修复会话、安装冲突 UI、
  安全模式横幅、只读清单与子插件展开）不要再以 client UI 形式加回：host 侧的冲突 / notice
  台账（`GatewayJob.conflicts` / `notices`）保留为可观测事实，但没有渲染方。
- 共享件副本：`src/mount-once.ts`、`src/host/dsh-home.ts`、`src/host/loopback.ts`、
  `src/host/http.ts`、`src/host/console-output.ts`、`src/host/detached-work.ts`、
  `src/client/body-mutations.ts`、`src/client/telemetry.ts` 由 `scripts/sync-shared.mjs`
  生成，禁止手改。

## 提交前检查

```sh
pnpm --filter @linxin666/dsh-client-ui-plugin-manager typecheck
pnpm --filter @linxin666/dsh-client-ui-plugin-manager test
pnpm --filter @linxin666/dsh-client-ui-plugin-manager build
```
