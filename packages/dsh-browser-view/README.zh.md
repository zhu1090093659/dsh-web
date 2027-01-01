# dsh-browser-view · DSH Web GUI 的实时浏览器视图

[English](README.md) | 中文

<p align="center">
  <img src="https://img.shields.io/badge/DSH-%3E%3D0.4.1--alpha.2-4c6ef5?style=flat-square&amp;labelColor=454a54" alt="DSH">
  &nbsp;
  <img src="https://img.shields.io/badge/license-BSD--3--Clause-blue?style=flat-square" alt="License">
</p>

> agent 驱动的那个浏览器，从对话旁边的标签页里看着。宿主半区掌管 devtools 连接：默认连它自己拉起的独立 Chromium，也可以连你开了远程调试的那个浏览器；浏览器半区贡献一个右侧栏标签页类型，于是页面在验证的当下就在眼前。

本包是 DeepSeek Harness（DSH）的外部插件，形态是 cordis bundle：`src/index.ts` 是宿主半区（Chrome 进程、CDP 会话、标签页登记、WebSocket 分发、agent 工具），`src/client/` 是浏览器半区（右栏标签页内容与它的 chip）。

## 它能做什么

- **实时标签页，不是定时截图**：CDP `Page.startScreencast` 的帧经一条 WebSocket 送来，来一帧画一帧。标签页显示当前页面、URL 与标题，以及 agent 最近做了什么。
- **十六个 agent 工具**：`browser_navigate`、`browser_click`、`browser_hover`、`browser_type`、`browser_press`、`browser_scroll`、`browser_snapshot`、`browser_find`、`browser_wait`、`browser_evaluate`、`browser_screenshot`、`browser_console`、`browser_network`、`browser_network_request`、`browser_tabs`、`browser_close`。
- **更省更稳的 agent 循环**：快照带修订号，接受 `query` 与 `max_nodes`，带上一次 `since_revision` 时返回差异；`browser_find` 只返回匹配节点，`browser_wait` 等待文本、选择器、URL 或选择器状态，`browser_evaluate` 执行有界表达式。点击、输入、悬停、按键和滚动返回紧凑的动作后观察差异。ref 指向快照记录的同一个元素，元素被替换后明确失败而不会改点另一个节点；动作前等待目标可见、启用且未被遮挡。当 `browser_snapshot` 超过内联输出字符预算（默认 120,000）或 `browser_evaluate` 超过 `max_chars` 时，内联结果会被截断（`truncated: true`），`overflowPath` 指向 DSH 宿主本机上的完整结果文件（保留的内联 ref 仍可点击；overflow 写入失败时不返回 `overflowPath`）。
- **按需读取更深的诊断**：Chrome 提供时，`browser_console` 记录来源位置与堆栈；`browser_network_request` 按 `browser_network` 的索引返回请求与响应头、请求体、有界响应体、耗时和传输大小。
- **每会话独立的浏览器上下文**：默认隔离模式下每个 DSH 会话各有自己的 CDP browser context（cookie 与存储），只看到自己的标签页，也不能点名操作其他会话的标签页。真实浏览器模式仍是显式的全宿主共享。
- **证据留在对话里**：每次 `browser_screenshot` 的结果都带图，于是对话记录保留的是 agent 真正看到的那一屏，而不只是一句转述。
- **看得见的动作反馈**：点击、悬停、定向输入、滚动与按键会点亮画面边框。带指针的动作让虚拟鼠标从上一位置滑向目标，描出实际解析到的元素边框，点击还会扩散一圈波纹。几何取自输入真正使用的视口坐标与元素边框，再投影到最新一帧；2.2 秒后、导航时、切换标签或来源时以及出错时都会清除。纯键盘动作只点亮边框。系统启用减少动态效果时，标记原地出现，不播放移动或脉冲动画。
- **默认隔离**：插件自己拉起 Chromium，用一次性 profile；只要下面那个模式关着，它就不碰你已经登录的浏览器。
- **按需接管你自己的浏览器**：把 `realBrowserEnabled` 打开后，插件经 CDP 接管你用远程调试启动的浏览器。本机每个 DSH 会话都能枚举、读取、导航、点击与输入它现有的全部标签页，以及之后新开的标签页；那个 profile 里已有的登录态直接可用，因为页面就跑在里面，插件不导入任何 cookie。
- **能进这台机器自己的 GUI**：全新隔离 profile 没有会话 cookie，本来只会看到 401 提示页。当导航落在 loopback 上的那页提示时，插件经宿主 WebServer 的 `webserver/entry-url` 事件要一条与 `dsh web` 启动时打印的同样的带票 URL，补一次。提示页有三种：token 交换页自己的那句话、宿主在路由准入阶段拒绝站点根地址时返回的裸 `unauthorized`，以及官方 remote-connection 插件在根地址渲染的「连接到此 Host」登录页（令牌表单或设备配对）；后两种只在请求 URL 就是本宿主自己的监听者（协议与端口一致）的根地址时才算数。种下的 cookie 只活在这个一次性 profile 里，随它一起销毁。
- **关闭是显式的，闲置页面由插件自己收尾**：不带 tab id 的 `browser_close` 只关调用它的会话自己打开的标签页；被接管浏览器的标签页，只有调用里点名它的 id 才会关。面板对这种标签页不提供关闭控件。另外，插件自己打开的页面在 `idleCloseDays` 天没有工具动作后自动关闭，被遗忘的页面不会比打开它的会话活得更久。

## 工作原理

```text
agent 工具调用 ──► 宿主半区 ──► CDP ──► 它自己的 Chromium，或你的 CDP 浏览器
                       │
                       └─ 投屏帧 ──► WebSocket ──► 右栏标签页内容
```

默认的隔离模式下，宿主半区在第一次工具调用时才懒启动 Chrome，钉住视口尺寸，并按标签页保留控制台与网络请求的环形记录，因此一次验证不必重跑页面就能回读。接管模式下，列出标签页或挂载面板会对着配置的端点开同样形态的会话，自己不启动任何进程。顶层文档被替换时两份记录都会清空；同文档导航（hash、query、SPA pushState）则保留。

## 截图保真

`browser_screenshot` 默认截无损 PNG：截图往往要被再看一遍，标注、细边框与小字号标签保持清晰，不会糊成 JPEG 的振铃。体积比像素更重要时用 `format` 切到 `jpeg`。

- **截一块，而不是整页**：`clip` 收 `{ x, y, width, height }`（CSS 像素），与 `browser_snapshot` 的 box、`browser_click` 的 `x`/`y` 是同一坐标系。带 clip 时默认按 2 倍渲染，`scale` 可以改。
- **`scale` 只取 1、2、3**：显式给出的值总是优先于 clip 的默认值。
- **为什么要这些额外像素**：模型侧一个视觉 token 格大致覆盖 42x42 像素，整屏截图本来就偏粗。要看细节，先从 `browser_snapshot` 取 box，再只截那一块；2 倍下同一个元素占用的 token 是整屏里的数倍。
- **越界会明确报错**：`clip` 落到被钉住的视口（隔离模式，1280x800）或标签页真实视口（接管模式）之外，或编码后超出宿主的附件体积预算，都会作为错误报出原因。没有渲染出来的区域不会返回图片。

## 界面席位

| 席位 | 类型 | 放什么 |
| --- | --- | --- |
| `sidebar.right.pane.tab` | keyed，session | 标签页内容 |
| `sidebar.right.pane.tab.title` | keyed，session | chip 的文字与图标 |

会话头部不再为该标签页提供入口：右栏自己的 tab strip 与 guide 胶囊已经能打开它，再加第三个入口只是挤占那一行。

标签页类型经 `ctx.sidebarRightTabs.register` 注册，用 `ctx.sidebarRight.openTabIn` 打开。它的 kind 是 `browser-view`，**刻意不是** `browser`：官方 `@deepseek-ai/dsh-client-ui-sidebar-browser` 占用了那个 kind，而 extension 档位会接管同名 kind，复用等于把官方那个标签页顶掉。

单占位的 `rightbar` / `rightbar.session` 仍然不碰：它们属于那一栏本身，不属于栏里的标签页。

## 配置

四个字段都是 volatile，因此设置表单由宿主按它们生成，改动无需重启即作用于运行中的插件。它们同时以「真实浏览器」卡片出现在「Web 扩展 → Web 插件」中，与插件行配置页编辑的是同一份取值。

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `realBrowserEnabled` | `false` | 接管用远程调试启动的浏览器，而不是拉起独立 Chromium |
| `cdpEndpoint` | `http://127.0.0.1:9222` | 要接管的浏览器的 HTTP 端点；主机不是 loopback 时直接拒绝 |
| `idleCloseDays` | `3` | 插件自己打开的页面在多少天没有工具动作后关闭；`0` 表示关闭该清理 |
| `exposeDebugTools` | `true` | 是否注册 `browser_console`、`browser_network`、`browser_network_request`、`browser_evaluate` 4 个诊断工具；关闭后仅保留 12 个核心可视化操控与截图工具 |

闲置关闭只认工具动作：任何解析到某个页面的 `browser_*` 调用都会重置那个页面的计时，在面板里看它不算。宿主每十分钟读一次窗口，所以改动在下一次扫描就生效、无需重启；没有浏览器在跑时什么也不扫描。计时只在内存里，宿主重启后每个页面的窗口从头开始。从你自己的浏览器接管的页面，永远不会被这个计时关闭。

打开接管、关掉接管、改端点，三者都只是从插件当前连着的浏览器上分离。外部浏览器与它的每个标签页都保持原样；下一次工具调用按当前设置重新连接。插件自己拉起的浏览器仍然按原有行为关停。

面板会标出当前模式，接管模式下还标出所连的端点。面板依旧只是视图：输入来自 agent。

浏览器要你自己先启动，端点那侧才有东西应答。

```bat
"C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="C:\chrome-cdp-profile"
"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --remote-debugging-port=9222 --user-data-dir="C:\edge-cdp-profile"
```

在那个 profile 里登录一次 agent 需要看的站点；插件驱动的是那些页面，不导入它们的 cookie。`--user-data-dir` 是必需项而不是可选项，原因见[已知限制](#已知限制)。

## 安全模型

- **两种模式都只走 loopback**：面板 socket 以 loopback 围栏，非本机来源在升级之前就被拒绝；CDP 端点的主机不是 loopback 时，在建立连接之前就被拒绝。面板 socket 与它的状态路由都声明匿名准入并自己执行这条围栏，因此在把未声明策略的路由默认按需鉴权处理的宿主上，本机调用仍能拿到它们。
- **CDP 端点没有鉴权**：devtools 协议没有凭据，本机上任何能连到那个端口的进程都能驱动同一批标签页。模式默认关闭，端点限制在 loopback，是为了把这份触达留在这台机器里。
- **隔离模式用一次性 profile**：Chrome 跑在系统临时目录下全新的 `--user-data-dir` 上，调试端口随机，用户真实浏览器的 cookie、会话与扩展都够不着。
- **登录态留在你自己的浏览器里**：插件读的是页面，不是 cookie 罐；被接管 profile 里的任何东西都不会被复制进插件、隔离 profile 或磁盘。
- **每个 DSH 会话都能看到每个标签页**：接管模式开着的时候，本机每个会话都能枚举、读取、导航、点击与输入被接管浏览器的每个标签页，包括接管之后新开的那些。这份权力是给这台主机的，不是给某一个会话的。
- **默认无头**：隔离模式下桌面上不会弹出窗口，标签页是唯一的可见视图。
- **闲置关闭不碰接管的页面**：扫描只选插件自己创建的 target，所以你自己的浏览器标签页仍然只有调用点名 id 才会关，插件卸载时那边也依然什么都不关。
- **进程寿命**：插件自己拉起的 Chromium 在插件卸载时被杀掉；插件卸载或配置变更只从外部浏览器分离，不关闭浏览器，也不关闭它的任何标签页。CDP socket 已关闭的会话在下一次调用时被丢弃、按同样方式分离——绝不关闭外部浏览器或其标签页——再重新连接到所配置的端点；重连失败按连接错误上报，所配置的来源绝不会被换成另一个。
- **Windows 兼容层**：隔离启动保留用户选择的兼容层 token，从浏览器环境中移除 Windows 自动附加的 `Detectors*` 项。若启动器以退出码 0 移交控制权，启动会继续等待真实的 DevTools 端点；卸载该会话时会关闭重启后的浏览器并清理它的一次性 profile。
- **失败是报错，不是降级**：端点没有应答时工具调用以连接错误失败，插件绝不回退到隔离浏览器，因此面板不会显示出所配置之外的那个浏览器。
- **令牌处理**：启动令牌每次导航现取、只在内存里，从不落盘；补票只发生在 loopback 目标且文档确实是 DSH 自己的鉴权页时，因此令牌不会被交给别的本地服务。裸 `unauthorized` 与登录页都先按宿主发布的监听者 origin 归因，确认是本机后才取票。
- **截断工具输出的 overflow 落盘是短暂且私有的**：截图绝不走 overflow 文件，仍然只经宿主附件服务落盘。只有超限的 `browser_snapshot` 与 `browser_evaluate` 工具结果会落入系统临时目录下的私有 `0700` 目录（文件以独占 `0600` 权限创建，绝不写进工作区或插件配置目录，内容绝不写进日志）。overflow 文件按 `toolCallId` 建索引，超出最新 3 个分组的旧分组整组清理，服务销毁与进程退出时删除残留文件。

## 已知限制

- 标签页只是**视图**。输入来自 agent 的工具调用，不转发你的鼠标与键盘。
- 动作反馈是短暂的示意，不是操作结果的证明。它标记的是派发输入时在已捕获帧上的几何位置，因此不改变 URL 的重排或单页更新可能让目标描边短暂与新布局错位；纯键盘输入没有指针或目标框。
- 接管模式列出浏览器现有的每一个标签页，包括与当前工作区毫无关系的那些；面板不过滤也不隐藏它们。
- Chrome 136 及以后对默认数据目录忽略 `--remote-debugging-port`，因此默认 Chrome profile 无法这样接管：要使用显式以非默认 `--user-data-dir` 启动的 profile（[Changes to remote debugging switches](https://developer.chrome.com/blog/remote-debugging-port)）。
- 没有用调试端口启动的浏览器，或已经退出的浏览器，会在工具调用上报连接错误。下一次调用的重试只重新连接所配置的端点；插件绝不替它启动真实浏览器。
- 标签页住在右侧栏里，因此需要那一栏存在；布局把栏收起来时它也一起不可见。
- 帧在页面变化时才产生，静态页面停留在最后一帧，而不是重复推流。每个面板 sink 通过 `coalesceLatest` 把帧突发合并为最新待投帧，并在 socket `bufferedAmount` 超过高水位（默认 512 KiB）时暂停帧投递，在背压下丢弃过时的中间帧，而非帧事件仍按序投递。
- 切换 chip 时内容保持挂载（`keepMounted`），socket 不会断；画面仍等下一次变化。
- 补票只覆盖站点根地址，因为 DSH 只在 `GET /` 时以 303 回应鉴权提示。
- 一个宿主一个 Chromium 进程；隔离模式下每个会话有独立的 CDP browser context，真实浏览器接管的标签页仍由全宿主共享。
- 隔离模式需要 Chrome 装在标准位置（或用 `CHROME_PATH` 指定）；它也是唯一会拉起浏览器的模式。
- 默认的隔离模式下视口被钉在 1280x800，因此 `clip` 必须落在视口内；视口外的区域直接报错，而不是滚过去再截。接管模式下边界是该标签页自己的布局视口。

## 安装

```sh
dsh plugin --profile web add @linxin666/dsh-client-ui-browser-view@latest
# 或从本地仓库检出安装：
dsh plugin --profile web add link:<this repo>/packages/dsh-browser-view
```

插件行只在启动时读取，因此安装或改动之后需要重启一次 DSH。

## 开发

```sh
pnpm --filter @linxin666/dsh-client-ui-browser-view typecheck
pnpm --filter @linxin666/dsh-client-ui-browser-view test
pnpm --filter @linxin666/dsh-client-ui-browser-view build
```
