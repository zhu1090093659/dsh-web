# Agent Note: 打包桌面版经外部整机重拉助手实现自动重启

Status: implemented

## Problem

在打包的 DeepSeek Harness 桌面版（已在 macOS 构建 `0.4.1-alpha.1` 实证）上，点击插件管理器工具条「立即重启」（`packages/dsh-plugin-manager`）会弹出写着「当前进程无法自动重启，请手动重启 DSH。」且只有「取消」按钮的面板。同一个 `manual` 方案也让 `dsh-usage` 原地更新弹窗（`UsageUpdateDialog`）无法确认重启，桌面用户每次都得手动退出并重开应用。

对桌面 `0.4.1-alpha.1` 外壳的检查（`app.asar` 内 `lib/main.js`、`lib/preload-app.cjs` 与 `dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js`）确立了三项事实：

- `window.dshDesktop` 由 `createProductApi()` 生成，只暴露 `fileActions`、`browser`、`fileDrag`、`deviceInfo`、`keyboard`、`shortcuts`、`textures` 与 `updates`（`channels`、`status`、`open`、`subscribe`）——preload 桥上没有任何重启宿主或重拉应用的方法。`dshDesktopBoot` 只提供 `ready` 与 `failed`，`dsh://` 深链只处理聚焦窗口的 `dsh://open`。「重启应用与 Host」菜单项（`restartAppHostMenu`）只在 `...development ? [...] : []` 分支中放进菜单，打包版永不显示。
- 当宿主在 `backend` 非主动停机时退出，`DesktopHostProcess` 向 `DesktopBackendController` 报告 `fail(new Error('dsh desktop host stopped'))`，其错误态触发 `reportFatal(state.failure, 'host')`：壳会写入崩溃报告并打开 `DesktopFatalRecovery`（标题 `startupFailed` 的错误对话框，选项含 `exit`/`restart`/`disable-plugins`/`report`，默认 `restart`）。因此裸退宿主等同于制造一次带模态对话框并落盘崩溃报告的假崩溃，而不是干净重启。
- `0.4.1-alpha.1` 的 Electron 主进程没有注册 `process.on('SIGTERM'|'SIGINT')`，其 `app.on('before-quit')` 会用 `event.preventDefault()` 拦截退出，并在有运行中任务或已排程提醒时弹出 `DesktopQuitConfirmation` 确认框。宿主自身收到 `SIGTERM` 会经 `profile-boot` 优雅停机（`createProcessShutdown` 处置整棵 Cordis 树、5 秒强制退出兜底、退出码 `0`）；`dsh-desktop-host` 还在与 Electron 主进程相连的 Node IPC 通道上注册了 `process.once('disconnect', () => stop())`，主进程消失也会触发同一套优雅处置。macOS 上的隔离 Electron 子进程探针证实：在宿主 IPC 断开、主进程被结束后，不会残留宿主或 Electron helper 进程。

## Decision

重启方案在 `relaunch`、`shell`、`systemd`、`manual` 之外新增第五种模式 `desktop`（`packages/dsh-plugin-manager/src/core/protocol.ts` 的 `RestartMode`、`RestartPlanWire` 与 `parseRestartMode`）。`dsh-usage` 与工具条读取并确认同一个 `/api/plugin-manager/restart` 网关路由，两个重启界面共用一条执行链路。

- **优先壳保证，其次整机重拉，否则 `manual`。** `planRestart` 在 `facts.desktop === true` 时：壳导出 `DSH_SHELL_RESTARTS_HOST=1` 返回 `{ mode: 'shell' }`；否则 `planDesktopRelaunch(facts)` 只在 `pid`/`ppid`（默认 `process.pid`/`process.ppid`）为大于 1 且互不相等的安全整数，且平台启动器来自磁盘上存在的事实时返回 `DesktopRelaunchSpec`：macOS 要求 `execPath` 匹配 `^(.*\.app)/Contents/MacOS/[^/\\]+$`，且对应 `.app` 目录与 `/usr/bin/open` 存在（`launch` 为 `/usr/bin/open <bundle>`）；Linux 优先绝对且存在的 `env.APPIMAGE`，否则用绝对且存在的 `execPath`；Windows 用绝对且存在的 `execPath`。任一事实缺失回退 `{ mode: 'manual' }`。`launch.env` 是删去 `ELECTRON_RUN_AS_NODE` 后的 `facts.env` 副本。
- **`desktop` 模式下宿主绝不自行退出。** `performRestart({ mode: 'desktop' })` 组装 `DesktopRelaunchJob`（`mainPid`、`hostPid`、`launch`、`$DSH_HOME/logs/plugin-manager-restart.log` 下的 `logPath`、`requestedAt`）并同步调用 `startDesktopRelaunch`（默认 `startDesktopRelaunchHelper`）：助手成功启动返回 `'desktop'`，spawn 失败或缺少 `plan.desktop` 返回 `'manual'`。它不调度任何 `process.exit`，助手起不来时正在运行的桌面完全不受影响。网关路由（`packages/dsh-plugin-manager/src/host/routes.ts` 的 `restartHandler`）保持 `GET` 无副作用，应答 `202 { restart: { mode } }`；同一网关实例一旦已派发 `desktop` 重启，后续 `POST` 直接应答 `202 { restart: { mode: 'desktop' } }` 而不再派新助手。
- **独立助手严格按序操作。** `startDesktopRelaunchHelper` 以 `process.execPath -e DESKTOP_RELAUNCH_HELPER <json>` 启动独立子进程（`ELECTRON_RUN_AS_NODE=1`、POSIX 下 `detached`、`windowsHide: true`、`stdio: 'ignore'`、`cwd = os.tmpdir()`）并 `unref()`，使助手处于独立会话、寿命长于宿主与 Electron 主进程。助手先拒绝危险任务（`mainPid`/`hostPid` 非整数、`<= 1`、彼此相等、等于助手自身 `process.pid`，或 `requestedAt` 早于 60 秒前），拒绝时不触碰任何进程。随后先等 900ms 让 HTTP `202` 送达浏览器，再向 `hostPid` 发 `SIGTERM` 并最多等 15 秒（未退则 `SIGKILL` 再最多等 3 秒），接着向 `mainPid` 发信号（先 `SIGTERM`，1.5 秒未退升级 `SIGKILL`，最多再等 3 秒退出），确认两者都消失后才启动 `launch.execPath` + `launch.argv`（POSIX `detached`、`stdio: 'ignore'`、子进程环境删除 `ELECTRON_RUN_AS_NODE`）。启动失败（spawn `error` 或 5 秒内非零退出）最多重试 3 次（间隔 1 秒），每一步追加写入 `job.logPath`，完成后退出。
- **客户端界面确认真实后果且绝不 POST `manual`。** `PluginListToolbar` 把 `desktop` 方案映射到 `restartPlanDesktop`（包内 zh/en 文案，`ru` 在 `dsh-i18n`），不显示 `shell` 模式专属崩溃报告提示；所有非 `manual` 方案提供确认按钮，POST 后显示 `restartDesktopAppHint` 并把重启按钮置为重启中禁用态。`dsh-usage` 的 `UsageUpdateDialog` 在 `parseRestartPlan` 与 `RestartPlanWire` 接受 `desktop`，渲染 `usage.update.restartPlanDesktopApp`（zh/en/ru），并像其它非 `manual` 方案一样：确认后 POST 一次并进入重启中视图，由整机重拉后的桌面新窗口加载新版本。桌面 `manual` 与拉方案失败兜底视图继续使用 `usage.update.restartPlanDesktopManual`。

## Testing

- `packages/dsh-plugin-manager/tests/restart-plan.spec.ts`：macOS 从 `.app` `execPath` 规划 `desktop` 并核验 `open`、文件缺失或 `ppid: 1` 或非打包 Electron 路径回退 `manual`、Linux `APPIMAGE` 选择且 launch env 剥除 `ELECTRON_RUN_AS_NODE`、`performRestart` 把任务交给 `startDesktopRelaunch` 且不调度自身退出、helper 启动失败降级 `manual`。
- `packages/dsh-plugin-manager/tests/desktop-restart-helper.spec.ts`：经 `startDesktopRelaunchHelper` 的真实子进程集成测试，以及由真实网关路由默认调用 `startDesktopRelaunchHelper` 的完整 HTTP `POST /api/plugin-manager/restart` 端到端测试（断言 `GET` 无副作用、夹具停止前先收到 `202`、宿主落盘后退出码 `0`、主进程 `SIGKILL`、重拉命令执行），使用 Node 夹具进程——收到 `SIGTERM` 写落盘标记并以 `0` 退出的宿主夹具、忽略 `SIGTERM` 的主进程夹具、写重拉标记的启动夹具；断言宿主在落盘后退出码为 `0`、主进程以 `SIGKILL` 结束、启动命令被执行。负向用例传 `mainPid: 1`，断言记录拒绝日志、宿主保持存活、启动命令从未运行。`afterEach` 结束并等待全部受跟踪夹具子进程退出并删除临时目录。
- `packages/dsh-plugin-manager/tests/restart-route.spec.ts`、`plugin-list-toolbar.spec.tsx`、`packages/dsh-usage/tests/update-notice.spec.tsx`：`GET` 无副作用、重复 `POST` 只派一次助手且均回 `202`、helper 失败降级 `manual`、工具条确认与重启中提示且无崩溃报告文案、`dsh-usage` 弹窗 `desktop` 方案确认只发一次重启 POST 并渲染 `restarting`。
- macOS 打包桌面 `0.4.1-alpha.1` 安装 `@linxin666/dsh-web-all@0.4.45` 后的真机验证（从「应用程序」重新打开 App，确保宿主进程启动晚于 `0.4.45` 文件落盘）：插件管理器工具条方案面板渲染 `desktop` 文案（`restartPlanDesktop`），连续三次确认重启均自动退出并重新打开整个应用。`~/.dsh/logs/plugin-manager-restart.log` 记录了三次标准四行序列，每组均以 `desktop relaunch started on attempt 1` 结束且无重试或失败行；每一轮停掉的宿主/主进程 PID 都与上一轮拉起的进程对逐次更替（`53970`/`53923` -> `56375`/`56310` -> `57015`/`56950` -> `57647`/`57584`）。`0.4.43` 的预下载失败（`prefetch: "failed"` 报 `Unknown option: 'ignore-scripts'`）已消失：最终宿主上 `GET /api/dsh-usage/update` 返回 `current: "0.4.45"` 和 `prefetch: "idle"`。

## Alternatives considered

- **等壳导出 `DSH_SHELL_RESTARTS_HOST=1` 或新增重启 IPC。** 否决作为唯一桌面路径：官方 `0.4.1-alpha.1` 两者都不提供，唯一的重拉菜单项又仅开发模式可见，只等壳会让桌面用户永远只能手动重启。只要壳声明了 `DSH_SHELL_RESTARTS_HOST=1` 就优先用 `shell`，因为壳原生拉起比整机重开 Electron 更轻。
- **用 AppleScript（`osascript`）或 `dsh://` 深链退出应用。** 否决：`dsh://open` 只聚焦已有窗口；AppleScript quit 既需要 macOS 自动化权限，又会进入 `before-quit`（`event.preventDefault()` 加 `quitConfirmation`），有任务或排程时弹出第二个模态确认框阻塞自动重启。
- **让宿主退出后由用户在壳恢复对话框里点「重启」。** 只在壳显式声明 `DSH_SHELL_RESTARTS_HOST=1` 时作为 `shell` 模式保留。壳不支持时这条路径会写崩溃报告、弹错误框并还要再点一次；`desktop` 模式由外部助手先 `SIGTERM` 停宿主再停主进程，正常流程不会触发 `reportFatal`，若中途失败也回落到壳自带的恢复对话框而不是静默死窗。
- **通过内部桥调用 `backend.stop()` + `backend.start()`。** 否决：`DesktopBackendController` 位于 Electron 主进程而非宿主进程，`0.4.1-alpha.1` 没有暴露调用它的 IPC 或 HTTP 路由；从宿主进程伪造一个控制器会变成进程树的第二个控制者。

## Consequences

- 在未设 `DSH_SHELL_RESTARTS_HOST=1` 的打包桌面上，插件管理器工具条「立即重启」与 `dsh-usage` 更新弹窗都能给出确认后自动退出并重新打开 DeepSeek Harness 的真实重启，而不再只显示手动重启说明。
- 整机重启桌面应用会中断该宿主上正在运行的 Agent 任务与定时工作；两个确认面板都在 `POST` 前写明这一后果，`GET` 永不触发。
- 因为宿主 `SIGTERM` 处置先完成（有界超时），Electron 主进程收到任何信号之前，宿主的账本与会话状态已经落盘。Electron 渲染层窗口内的瞬态 UI 状态会经历一次近似强制退出级别的应用重开。
- 交叉引用：原地更新链路见 [usage inline update](../feature/2026-12-26-usage-inline-update-and-aggregated-notes.md)；profile 更新本身仍归官方 `pluginManager.updateBundle` 所有，见 [official update bundle](2026-10-18-plugin-manager-official-update-bundle.md)。
