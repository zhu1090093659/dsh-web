# dsh-plugin-manager · DeepSeek Harness (DSH) 客户端插件可视化管理与启停中心

[English](README.md) | 中文

<p align="center">
  <img src="https://img.shields.io/npm/v/@linxin666/dsh-client-ui-plugin-manager?style=flat-square" alt="Version">
  &nbsp;
  <img src="https://img.shields.io/badge/DSH-%3E%3D0.3.0--rc.4-4c6ef5?style=flat-square&amp;labelColor=454a54" alt="DSH">
  &nbsp;
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="License">
</p>

<p align="center">
  <strong>DeepSeek Harness（DSH）官方 Web GUI 与桌面客户端插件生命周期与更新管理中心</strong><br>
  <em>已装插件版本比对 · 一键批量检查更新 · 运行时兼容性门禁 · 冲突预检与安全回滚 · 桌面客户端与 Web 双通道</em>
</p>

面向 dsh web GUI 与官方桌面客户端「插件」面板的更新检查与生命周期管理插件：补齐官方插件管理页没有的能力——把已装插件与其 registry 来源的版本比对（含 DSH 运行时兼容门禁）作为插件页内的一个区块渲染，并在该页「已安装」标题旁加一条列表级工具条：一次检查全部已装插件，一键更新其中的第三方插件，再重启 DSH 使更新生效。安装、卸载与启停由官方页面负责（面板归它所有）。

## 功能

- 向官方插件页注入更新区块（该页声明的 `plugins.detail.section` 席位），只渲染在已安装组合包的页面上；当官方详情页已自带原生「版本」区块（`[data-plugin-versions]`，DSH 0.2.3-alpha.2+）时自动退让以避免重复（仅在该包存在本地已忽略更新版本时显示精简的恢复提示条）；设置里不注册本包自己的分区。在 DSH 0.4.0-alpha.1 上 `plugins.detail.section` 仍是接收 `subject` 的详情列表槽，而 `plugins.section.detail` 是按键控的 `ctx.pluginSections` 分组详情槽（参数为 `entryId`，不含 `subject`），因此本区块继续留在 `plugins.detail.section`。
- 在官方「插件」页提供列表级工具条。分栏导航布局（DSH 0.3.0-rc.4+）把工具条前置到页面原生的 `[data-plugin-toolbar]` 起始处（官方「刷新」「添加插件」左侧），批量按钮沿用官方控件的 32px 高度、8px 圆角、字号与工具条间距；分组列表布局则插进「已安装」标题（`[data-plugin-group="bundles"]`）内。两种布局都没有为这些批量控件声明专用席位，因此工具条使用独立的 React root，并靠家族共享的 body mutation hub 保持就位；列表级批量工具条不强迁进详情槽。一次点击检查全部已装插件；面板列出有新版本的第三方插件（当前运行时版本不够的行附上其声明的 DSH 最低版本）；「全部更新」用一个 host 任务按顺序应用合格行并显示逐行进度——被拒的行就地写明原因，整批继续跑后面的行；随后「立即重启」使更新生效（见「已知限制」中的重启说明）。官方 `@deepseek-ai/` 包绝不参与批量更新——它们的版本属于 DSH 安装本身。
- **按版本忽略更新**：列表面板中的每个更新行与组合包详情页查到的更新都提供「忽略此版本」。规则以「插件 id + 提供的版本」保存在当前浏览器，只把这一条从「全部更新」与单包更新中排除；其他插件照常更新，出现更新版本后会重新显示。被忽略的行保留在独立区域，可点「恢复更新」撤销。本地存储不可用或内容损坏时降级为空规则或当前会话内规则，不阻断更新检查。
- 双通道传输：带官方安装器服务的运行时（DSHCode 与 1.0.4 checkout 版 web）走官方 `/plugin-installer`、`/plugin-control` loopback RPC 通道；npm 发布的官方 web 没有这些通道，本包的 host 半区挂载 loopback 门禁的 HTTP 网关——安装/卸载 spawn 官方 `dsh plugin` CLI（唯一写入器），启停写入 `disabled` 覆盖行。应用自有 profile（打包桌面启动）的安装、更新与卸载走第三种写入器：宿主挂载的官方进程内插件管理器，因为 CLI 完全拒绝写该 profile。
- 检测旧聚合包 `@linxin666/dsh-web-ui-all`，把更新动作转换为到 `@linxin666/dsh-web-all` 的事务迁移；网关先移除旧包、安装精确版本的新包、恢复旧聚合包的层顺序，并在 `--dump-config` 通过后才报告成功。
- 更新前校验 DSH 运行时兼容（issue #754）：更新检查读取最新版本清单声明的 DSH 最低版本（`dsh.engines.dsh`，兼容回退读顶层 `engines.dsh`），按 node-semver 范围求值——用的正是官方启动门禁那一句 `semver.satisfies(host, range, { includePrerelease: true })`，因此 `||` 备选、`^` 与 `~`、空格分隔的多比较器与 x-range 在这里的判定与启动时完全一致——并在更新动作旁显示要求。运行 DSH 确实不满足要求时禁用更新并提示升级 DSH。宿主无法核验要求时（运行版本读不出来，或声明不是 node-semver 能解析的范围）是另一种结论，有独立文案：不预设原因，也绝不把用户推去升级一个从未参与比较的 DSH。两种结论都不放行更新，host 更新路由在两种情况下都会在启动任何 CLI 任务前返回 412。
- npm 运行时保护下次启动：安装后网关校验依赖真实落盘、拒绝重复入口 id 认领与引用不可解析包的 insert 行，并用 CLI 的 `--dump-config` 做组合预检；冲突或失败的安装会经官方 remove 路径自动回滚，绝不触碰现有插件。
- 通过官方 `plugins.tab` 槽位在「插件」页的其余视图旁提供「内置插件」入口；标签页外观、切换与语言更新由官方页面负责，标签页内容区渲染插件管理视图。插件采用贴左的只读浏览分类导航（全部、已启用、已停用、会话与上下文、模型与智能体、工具与能力、数据与存储、界面与设置、扩展与运行时、其他），只依据官方行 id 与模块族归类并显示实时数量。右侧保留响应式卡片网格、范围与搜索控件，在剩余宽度内最多展至 1520px，因此高分屏会得到更多列并按视口高度扩容每页数量。分类只筛选本地呈现，不改归属或 Loader 顺序。分组默认只列「没有任何已安装 bundle 的补丁所插入」的 Loader 行，采用减法口径使 profile 补丁 insert 块中的行（例如 Computer Use 的 `computer-use` 与 `computer-use-cua-driver-native`）得以正常呈现；分组标题旁的控件可以展开，展开后在同一列表里追加其余全部 Loader 行，每条已归属行会显示「来自 <bundle 包名>」，说明它同时出现在那个组合包的详情页里。两种范围都可按当前语言标题、模块包名、行 id 或组合包归属搜索，匹配结果每页保留 20 项基线，并在实测列数、卡片高度与视口高度允许时按整行扩容（窗口尺寸变化后回到第 1 页），同时提供上一页/下一页。展开/收起、搜索、清空与翻页只改变已读取集合的本地视图，不重新读取、不写入、不改任何行的启停状态；两种范围下开关行为一致：每行提供启停开关，调用官方 `pluginManager` 远端的 `setPluginEnabled` 写入 profile 补丁层并热应用（带 HMR 的 profile 无需重启）；官方 manager 判定为只读的行（`management-required` / `unaddressable`）显示为禁用开关并标明锁类型，本包不自建白名单；切换被接受后界面重读 Loader 确认状态，失败则按官方 `error.code` 呈现提示。
- 通过官方 `plugins.tab` 槽位提供独立的只读「Agent 预设」页签。主从工作区左侧列出模式，默认项排在最前，并显示组合行总数、已开启行数和启用比例条；选择一种模式后右侧更新为该组合的插件卡片网格，逐项显示可读名称、模块与行标识，以及已开启、已关闭或含条件表达式的条件启用状态。由于预设行由组合决定，工作区不提供启停开关；无法读取的组合可被选中并显示原因。桌面宽度下工作区占满主区域：模式栏贴靠主区域左缘并以分隔线收边，与官方「我的」插件详情布局一致；右侧所选组合在剩余列内居中显示，最宽 1520px。
- 支持 `ctx.pluginSections` 与 `plugins.section.detail` 的宿主（如 DSH 0.4.0-alpha.1）还会在「已安装」侧栏获得「插件管理分组」分组（order 10，含「内置插件」与「Agent 预设」两个条目，不写 `packageName`，分组标签随语言切换更新）。这两个条目进入官方侧栏搜索索引，搜索命中后由官方页面打开对应的 `plugins.section.detail` 详情（按 `entryId` 渲染内置插件或 Agent 预设视图）；分组详情顶部的两个相关入口按钮优先调用 `pluginNavigation.openSection(sectionId, entryId)` 打开指定分组，当 `pluginNavigation` 或 `openSection` 缺席/抛错时回退到详情槽自身的 `selectEntry(entryId)`。`plugins.section.detail` 通过 `slots.inject` 注册，`pluginSections` 通过 `ctx.inject`（或可选 `get` 回退）挂载并随服务迟到/撤回与卸载释放；`plugins.tab` 两个原页签继续保留。`plugins.item.preview` 是官方 `plugins.item` 内置项 hero 的 16:9 特性预览槽（按 `plugins.item` id 键控），本包不注册 `plugins.item` 分区，因此不向其中塞入无属主的预览项。

## 安装

### 从 npm 安装（推荐）

```sh
dsh plugin --profile web add @linxin666/dsh-client-ui-plugin-manager
```

### 从仓库安装（开发调试）

```sh
git clone https://github.com/zhu1090093659/dsh-web.git
cd dsh-web
pnpm install && pnpm -r build
dsh plugin --profile web add link:$(pwd)/packages/dsh-plugin-manager
```

重启 `dsh web` 后，官方「插件」面板中的组合包页面出现该更新区块。

## 配置

本包不携带配置命名空间。更新的写入在下次重启后生效。

## cordis 服务

浏览器半区把共享的双通道 face 以 cordis 服务名 `pluginManager` 提供，兄弟客户端插件无需重复实现通道探测即可驱动与观察插件管理。用 `ctx.inject(['pluginManager'], cb)` 注入并读取 `ctx.pluginManager`：

- `isLoopback: boolean` — 本浏览器是否具有使用 host 路由的 loopback 权威。
- `list(): Promise<InstalledPluginItem[]>` — 读取已装快照。
- `install(spec): Promise<InstalledPluginItem>` — 从 npm spec 或 git URL 安装一个插件。
- `uninstall(id): Promise<InstalledPluginItem[]>` — 卸载一个插件。
- `status(): Promise<InstallProgressItem>` — 读取当前安装/更新进度。
- `failures(): Promise<PluginFailuresSnapshot>` — 读取宿主侧记录的插件启动失败环（插件 id、消息、堆栈、安装路径）；无失败环的运行时返回空快照。
- `setEnabled(id, enabled): Promise<InstalledPluginItem>` — 经当前通道（官方安装器 RPC，或网关写 profile patch 的 `disabled` 行）翻转插件的下次启动启用状态；宿主重启后生效。
- `onChange(cb): () => void` — 订阅成功变更；`install()`、`update()`、`uninstall()`、`setEnabled()` 任一成功 resolve 后触发，返回退订函数。

契约事实源在 `src/core/service.ts`（`PluginManagerService`）。服务随插件生命周期提供，插件卸载即消失。服务与更新区块共享同一个 face，因此 `onChange` 订阅者观察到的是同一批变更。

## 已知限制

- 仅限本机：LAN 或远程浏览器只显示「仅限本机操作」提示（与官方安装器页同一边界；网关对非 loopback 请求返回 403）。
- npm 发布的官方 web 上，网关写入经官方 CLI 执行。网关先从 host 进程 PATH 解析 `dsh`，再从运行中 host 入口上层各项目根的 `node_modules/.bin` 回退查找，然后回退到运行中 host 包自身的 `lib/bin.js`，最后回退到桌面安装包自带的 CLI 启动器（位于 Electron 资源目录下：Windows 为 `runtime/cli/bin/dsh.cmd`，其他平台为 `runtime/cli/bin/dsh`）——最后这条覆盖打包桌面端：host 从 `app.asar` 内运行、私有 host 包不带 `lib/bin.js`、安装包剥除所有 `.bin` shim 目录，且启动器只把自带的 `node` 放进 host 的 PATH；Node 脚本形式的 CLI（npm/homebrew shim、`.bin` 符号链接、`lib/bin.js`）由不依赖 PATH 的解释器执行——安装包里 CLI 旁有 `node` 时用它，否则用 host 自身的解释器；CLI 所在目录放在子进程 PATH 首位，使 `dsh plugin` 运行能找到同处安装的 pnpm。全部来源都没有 CLI 时，走 CLI 的写入才不可用——应用自有 profile 由官方进程内管理器写入，不需要任何二进制，其安装、更新与卸载路由也不要求它。CLI 输出按字节一次性解码，Windows 中文控制台（CP936/GBK）的报错文本可读而不再是替换字符。git 源安装可能耗时数分钟，以后台任务运行。网关更新只适用于 npm registry 源，由 host 解析最新版本，且仅当同一已装包报告该精确版本时才算成功。
- 应用自有 profile（打包桌面客户端）的安装、更新与卸载走宿主挂载的官方进程内插件管理器——即该 profile 官方插件页所用的同一个写入器：CLI 直接拒绝 `--profile desktop`，启动器则把自带的包管理器调用交给该管理器。任务、状态轮询与校验与 CLI 路径一致：安装必须新增一条此前没有的依赖、卸载必须删除一条依赖、更新必须报告路由解析出的版本；而 CLI 专属的守卫（重复挂载剥离、insert 行与启动预检）仍留在 CLI 写入器一侧，因为该路径下官方管理器会自行校验并应用 bundle。管理器返回的判定会先于 profile 被读取：被拒绝的运行以 `application: 'failed'` 解析而不是抛错，因此任务上报该运行的真实原因（pnpm 诊断文本，或 `incompatible-version` 拒绝点名的包），而不是在 profile 未变之后给出一句空转文案。自 0.2.2-rc.1 起，替换本身也由该管理器负责：`updateBundle(name, version, { requestId })` 先核验目标（必须存在、声明 bundle、接受当前 DSH 版本），宿主挂载 `hmr` 时移除已装版本，用找到的勾选状态安装目标，安装失败或取消时把被移除的版本装回——因此一次更新就是一次官方调用，而不是本包自己拼的阶段序列；失败时旧版本由管理器自己放回，插件仍是可用的。本包只补两件该调用没覆盖的事：更新落地后把这个组合包放回它在 `dsh.profile.bundles` 里的原位（移除加重装会把它追加到末尾，而该数组就是 loader 套用 patch 的层级顺序），以及 `bundle-in-use` 移除拒绝只重试一次、针对官方守卫自己 reload 后留下的状态，第二次仍被拒才在报告里点名重启并还原被取消的勾选。没有 `updateBundle` 的管理器会被如实报告，而不是退回手写的两阶段——本包 `dsh.engines.dsh` 的下限就是这个前提。批量动作走同一原语：一个网关任务（`POST /api/plugin-manager/updates`）按单条路由同一套规则解析每个 id，再按顺序逐条应用，因此被拒的行是那一行的答案，而不是整批的终点。其余运行时的安装、更新与卸载仍以 CLI 为唯一写入器。
- 兼容性门禁只在目标清单声明了最低 DSH 版本时生效；未声明 `dsh.engines.dsh` 的包更新不被检查，官方安装器运行时（DSHCode 与 checkout 版 web）不经过本门禁（其更新走官方安装器）。运行中的 DSH 版本读取安装自身的 `@deepseek-ai/dsh` 清单——启动器把它作为 profile 的 install anchor 发布——无需子进程、无需 PATH，因此打包桌面端也能作答；运行时不发布 anchor 时回退到 `dsh --version`。宿主完全无法核验的要求按「无法确认」呈现，而不是报成低于下限：两者都拦住更新，但只有后者会让用户去升级 DSH。
- npm 运行时上的启停显示下次启动的真实生效值：profile 覆盖行优先，其次由所装 bundle 自带的 `disabled` 行决定（聚合包的按需开启家族），两层都未提及的行视为启用。开启一个被 bundle 停用的行会写入显式 `disabled: false` 覆盖行——只删除用户行只会退回 bundle 默认值；该运行时 loader 在下次启动时认读这些行，但这条路径不如官方桌面写入器经过充分锻炼。
- 重启是显式、需用户点击且有四种模式的动作，路由按方法区分：`GET /api/plugin-manager/restart` 只读「重启方案」（wire 形状为 `{ restart: { mode, unit? } }`，无副作用，因此浏览器预取或直接输入 URL 都不会停掉宿主），`POST` 才执行（应答 `{ restart: { mode } }`）；其他方法一律 405 拒绝。工具条先读方案，确认面板说的后果与实际执行的一致。终端启动（`dsh web`）时宿主启动一个 detached helper：等旧进程退出后按原命令行重新拉起，端口先释放再被替换进程绑定，替换进程的输出写入 `$DSH_HOME/logs/plugin-manager-restart.log`。可证明的 systemd 用户服务下（`INVOCATION_ID` 存在、cgroup 末段是 `*.service`、路径在 `/user.slice/` 下且 `$XDG_RUNTIME_DIR/systemd/private` 存在；system scope 与其它受监督启动维持 manual），确认面板会明确写明将要重启的 unit 名；执行时严格先应答 202 再请 systemd 执行 `systemctl --user restart <unit>` 由 systemd 停旧起新（因 stop job 在请求入队即开始），若命令失败只记录到 `$DSH_HOME/logs/plugin-manager-restart.log`，宿主继续服务。打包桌面应用下本插件无法重启任何东西——进程树归 Electron，detached 重拉只会与桌面外壳抢同一端口，而官方外壳对宿主退出只做 `fail("dsh desktop host stopped")` 并显示错误页，没有「请壳重启宿主」的通道——因此桌面端只在壳导出 `DSH_SHELL_RESTARTS_HOST=1`（宣告会把退出的宿主重新拉起）时才让宿主退出；壳没有这个保证时，重启面板如实写「当前进程无法自动重启，请手动重启 DSH。」、给出替代路径——退出 DeepSeek Harness 后重新打开，并且不提供确认按钮。无终端且非可证明 systemd 用户服务的启动（受监督进程、编辑器任务）同样保持不动，工具条提示手动重启。不重启时，更新后的插件代码在下次启动生效。
- npm 运行时上重复 insert id 认领在安装后即被检出并自动回滚新插件（共享 id 写 disabled 无法阻止 loader 的重复检查，只会误伤现有插件）。
- npm 运行时的启动预检（`--dump-config`）能抓组合失败，静态 insert 检查能抓引用不存在包的 insert 行；真正的运行时 import/apply 失败仍要到下次启动才暴露。
- 重复挂载保护（网关模式）：官方 CLI 的 bundle 对账会在任何安装/卸载后把所有声明 `dsh.bundle` 的依赖重新加进 `dsh.profile.bundles`——包括组合树里已由 patch 行挂载的包（bundle 以 patch 行挂载外部插件时），下次启动会重复挂载而失败（`duplicate prefix route`）。每次 CLI 变更成功后，网关只把「本次新增且已被 patch 行挂载」的 bundles 条目剥除（清单写入走备份 + tmp + 原子 rename），并在任务结果上为每个被剥除的条目发一条 notice；正常安装的 bundles 条目与用户此前已有的条目一律不动。
- wire 形状镜像官方安装器协议；漂移时宽容解析器降级为错误行，不误操作。

## 安全模型

- 信任边界是 loopback 门禁：每条网关路由都要求 loopback socket 地址、loopback Host 头与非跨站来源（socket + Host + Origin + `sec-fetch-site` 四重），与官方安装器通道同一权威。远程来源的浏览器没有可达路径；被拒请求返回 HTTP 403 与 `{ ok: false, error: "forbidden: loopback-only" }`。
- 变更类路由（install / update / remove / set-enabled / restart）不带 token：loopback 权威即本机用户，与官方通道同模型。重启路由是唯一作用在进程层面的路由：它绝不臆造命令行（只重放本进程自身的 `execPath` + argv，并剔除 inspector 开关），对无法确认为终端启动或可证明 systemd 用户服务的宿主拒绝重拉（只认受控的 `systemctl --user restart <unit>`，system scope 与其它受监督启动维持 manual），在打包桌面应用下只在壳声明 `DSH_SHELL_RESTARTS_HOST=1` 时才让本进程退出。因此任何本机进程都能驱动插件安装与卸载，且 npm 安装会执行包的 install 脚本——请将本网关视为「设计上即本机代码执行」，绝不暴露到 loopback 之外。
- 安装 spec 与包 id 含命令行展开字符或控制字符时一律拒绝。Windows 下，npm shim 会解析为 `node.exe` 加包内 `bin.js`；DSH Desktop 打包 shim 附近没有 npm 布局，因此通过带完整预引用、逐字参数封套的 `cmd.exe /d /s /c` 执行；该命令解释器按绝对路径定位（`ComSpec`，其次 `%SystemRoot%\System32\cmd.exe`）而不再依赖裸名的 PATH 查找，因此 PATH 缺系统目录的宿主仍能执行 shim；若 spawn 仍失败，则该次作业以失败结算并带出原因，绝不带走 dsh 宿主进程。桌面 profile 从打包启动器环境值或持久化的 profile 选择中读取；应用自有 profile 的安装、更新与卸载由 host 半区直接调用宿主挂载的官方 `pluginManager` 服务（与官方插件页经自身 RPC 面驱动的是同一个写入器），其权威同样是 loopback 门禁加用户点击。
- 变更经同一队列串行，并发任务的 before/after profile 快照绝不交错。安装只有在依赖真实落入 profile 后才判 done（卸载以依赖消失为准），绝不轻信成功退出码。
- 启停操作会在该变更队列内重新读取最新 profile 清单，并在写入前以 `404` 拒绝过期或未知的包 id，因此卸载后遗留在面板里的旧行不会制造孤儿 `disabled` 覆盖。
- 冲突处置是 owner-aware 的：重复入口 id 或引用不可解析包的 insert 行会经官方 remove 路径回滚**新**包；网关绝不对共享 id 写 `disabled` 行（那既阻止不了 loader 的重复检查，又会误伤现有插件）。
- 启动预检（`--dump-config`）只组合 patch 层、不 import 条目：能抓组合失败，抓不到 import 期失败——后者仍在首次真实启动时暴露。
- 启动 profile 的解析顺序为 `--profile`、宿主在 `profileContext` 上发布的启动 profile、打包启动器 argv 中按位置携带的 profile 目录（Electron 会剥掉 exec 开关，桌面宿主因此按位置拿到 profile 目录）、`DSH_PROFILE`、`web` 子命令、打包应用持久化的选择。已发布 profile 优先于环境变量：打包桌面端两者都不传，而全局 `DSH_PROFILE` workaround 可能指向运行中宿主根本不读的 profile。
- 宿主发布的启动 profile 属外来输入：其名称做路径穿越校验，其目录必须是绝对且不含穿越的路径，其 patch 路径只有等于该 profile 自己的 `cordis.patch.yml` 时才被接受——patch 路径是写入目标。patch 写入走备份 + tmp + 原子 rename（`cordis.patch.yml.bak-plugin-manager`）。
- 重复挂载保护只写 profile 清单的 `dsh.profile.bundles`，与 patch 写入同一纪律（备份 + tmp + 原子 rename，备份为 `package.json.bak-plugin-manager`）；只移除 CLI 刚加入且与既有 patch 行挂载重复的条目；保护写回失败会让任务显式失败，绝不静默留下破坏下次启动的状态。

## 数据遥测

浏览器半区每个 UTC 日向 dsh-market.com 发送一次匿名安装心跳：仅含一个 localStorage 随机 ID 与本包名，无其他数据。服务端只存储该 ID 的加盐哈希，不存 IP，且只暴露聚合计数。完整契约见 [docs/telemetry.md](../../docs/telemetry.md)。

## 许可证

BSD-3-Clause。
