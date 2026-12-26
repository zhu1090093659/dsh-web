# AGENTS.md — dsh-browser-view

DSH Web GUI 插件 dsh-browser-view（实时浏览器视图）。包级规则：只写本包特有约定，
不重复根 AGENTS.md 与 packages/AGENTS.md 的全局/包级规则。

## 本包要点

- **帧流防背压**：`BrowserViewService` 的 `frame` 广播按 sink 经 `src/core/coalesce.ts` 的 `coalesceLatest` 合并（最多一个在途投递 + 一个最新待投帧，投递严格串行），并在 sink `bufferedAmount` 超过高水位（默认 512 KiB）时等待容量、丢弃过时中间帧；`state` / `action` / `error` / `hello` 等非帧事件保持同步按序投递，不进入帧合并器。
- 双半区职责：`src/index.ts` + `src/host/` 掌管 Chrome 进程、CDP 会话、标签页与
  WebSocket 分发；`src/client/` 只画帧与状态，不解析 devtools 协议。
- `src/core/protocol.ts` 是两侧唯一的线上契约（事件、命令、数据结构、版本号与
  校验函数）。改它等于同时改两侧：先改契约，再让两侧对齐，不要各自加字段。
- 席位：`sidebar.right.pane.tab`（keyed/session，标签页内容）、
  `sidebar.right.pane.tab.title`（keyed/session，chip 文字与图标）。两者都经
  `ctx.slots.inject` 声明感知注册。会话头部**不再**有入口：右栏自己的 tab strip
  与 guide 胶囊已经能开这个标签页，头部再加一个只是挤占那一行；不要再加回来。
- 标签页类型经 `ctx.sidebarRightTabs.register` 注册，由右栏按 `kind` 打开；
  `kind` 固定为 `browser-view`。**禁止**改成 `browser`：官方
  `@deepseek-ai/dsh-client-ui-sidebar-browser` 占用该 kind，extension 档位会接管它，
  等于顶掉 shipped UI。
- **禁止**注册 `rightbar` / `rightbar.session`——两者是那一栏本身的单占位，已被官方
  占用。
- 面板是右栏标签页，不是浮层也不是中央页面：不要引入 `position: fixed`、自管显隐或
  `main` / `sidebar.panellist` 注册；`keepMounted` 必须保持开启，切 chip 不能断 socket。
- 面板承载的是**帧**，不是 iframe：被控页面在宿主侧的独立 Chromium 里，浏览器半区
  既无沙箱网络也无同源权限去嵌它。
- 浏览器半区值导入只允许平台种子表成员。两个 `sidebar.right.pane.tab*` 键直接用
  owner 自己的声明，不要本地抄——抄一遍会因 `TabHookContext` 未从 barrel 导出而
  TS2717。

## 安全语义

- 面板 socket 只允许 loopback；非本机请求在升级前即拒绝。
- 默认隔离模式的 Chrome 用系统临时目录下的一次性 `--user-data-dir` 与随机调试端口启动；
  不得把默认模式改为接管用户已登录的浏览器配置目录。
- `realBrowserEnabled` 是默认关闭的显式 opt-in：CDP HTTP 端点与发现返回的 WebSocket 都
  必须重新校验 loopback；连接失败不得回退隔离模式。真实模式不改写真实页面视口，权限
  与关闭规则以 README 的用户契约为准。
- 插件 dispose 时必须停掉投屏：隔离模式杀掉自己启动的 Chromium 子进程；外部 CDP 只
  分离，不关闭浏览器或其标签页。配置切换同样只分离外部会话。修改生命周期要同步 README
  的 `安全模型` 与本节。
- Windows 兼容层与重启清理：隔离启动传给浏览器的环境只剔除 `__COMPAT_LAYER` 中自动
  附加的 `Detectors*` token（大小写不敏感，保留用户其他层；仅在为空时删除变量），不得改
  宿主环境。启动器以退出码 0 移交时继续等待真实 DevTools 端点；停止或失败清理不得把
  已退出的启动器当作浏览器已停止，应通过真实端点结束重启后的浏览器并确认它已消失。
- 闲置关闭（`idleCloseDays`，默认 3 天，0 关闭）只关本插件自己创建的标签页：
  `TabManager.idleCandidates` 只认 `origin === 'created'`，接管的真实页面永不因计时被关闭。
  活跃信号只有工具调用（`BrowserViewService.tabFor` 解析成功后 touch），面板观看、投屏帧
  与选中都不算；计时只在内存里，宿主重启后从零开始，不落盘。改这条要同步 README 的关闭
  契约与本包 Agent Note。
- 传输已关闭的会话（外部浏览器重启或崩溃、隔离模式的 Chromium 退出）在下一次调用时按
  同一套清理被替换：外部会话只分离，隔离会话杀掉已退出的子进程后重新拉起；替换失败按
  连接错误上报，绝不切换到另一种模式。
- 截图只经宿主附件服务（`ctx.get('attachments').saveImage`）落盘，因为 image part 的
  `attachment` ref 必须由该服务签发；截图副本绝不写进 overflow 或临时文件，附件服务缺席时
  `browser_screenshot` 必须报错，不得伪造图片或改走临时文件。页面文本或控制台内容不得写入
  工作区、`$DSH_HOME`、插件自有持久目录、日志或缓存；唯一例外是超限 `browser_snapshot` /
  `browser_evaluate` 工具结果的临时 overflow 指针（仅写 `os.tmpdir()` 下本进程私有 `0700`
  目录、独占 `0600` 文件，按 `toolCallId` 整组保留最新 3 组，并在 service dispose 与进程退出时
  清理，详见 README 安全模型）。

- 鉴权补票（`src/host/auth.ts`）：只对 loopback 目标、且文档确实是 DSH 自己的鉴权页
  时才经 `ctx.emit(webServer, 'webserver/entry-url', ...)` 取令牌，每次导航最多补一次；无
  `webServer`、未返回候选 URL、取票抛错或补票后仍是鉴权页都必须
  **静默退化**，不得报错或改变导航结果。令牌只经内存流转，不落盘。鉴权页有三种形态：
  token 交换页的 `dsh web authentication required` 文本、post-#8266 宿主在路由准入
  阶段拒绝时返回的裸 `unauthorized`，以及挂载官方 remote-connection 时根地址的 401
  「连接到此 Host」登录页（文案随语言变化，按 `h1#title` + `form#token-form` /
  `dsh-device-pairing` 结构识别，见 `LOGIN_PAGE_EXPRESSION`）。后两种是任何本地服务都
  可能出现的通用形态，只有当请求 URL 与 `ctx.webServer.getOrigin()` 是同一个 loopback
  监听者（协议与端口都一致）且为根地址时才当作本宿主的鉴权页。
- 路由准入：state 路由与 socket upgrade 必须声明 `auth: 'anonymous'`。post-#8266 宿主把
  未声明策略的路由默认按 `required` 拒绝，面板会看不到状态、socket 也升不上去；准入
  放行后仍由插件自己的 loopback 围栏（`isLoopbackRequest`）裁决。这条与 diagrams /
  usage / task-board 等自围栏路由同一写法。

## 提交前检查

```sh
pnpm --filter @linxin666/dsh-client-ui-browser-view typecheck
pnpm --filter @linxin666/dsh-client-ui-browser-view test
pnpm --filter @linxin666/dsh-client-ui-browser-view build
node scripts/verify-docs.mjs --check
node scripts/i18n-audit.mjs --check
```
