# dsh-ssh 与 dsh-task-board-ssh 历史修复矩阵

> **2026-12-21 校准提示**：下方 118 行表格保留的是矩阵截至 `2efd14503` 的原始状态标签与测试引用，作为历史快照。2026-12-20 全量审计核实其中若干行存在 SUT 错配、部分子根标成全量 `new-pbt` 或漏标已有 PBT。校准后的拓扑计数、错配修正、旧假 PBT 治理和 `2efd14503..HEAD` 新增 `^fix` 提交覆盖见文末 `## 2026-12-21 审计校准与新增修复登记`。

范围：`git log --since='2025-08-01' --format='%h|%ad|%s' --date=short -- packages/dsh-ssh packages/dsh-task-board-ssh` 中 subject 以 `fix` 开头的提交（不区分大小写，含跨包修复中触及这两个包的提交）。

计数对齐命令：

```sh
git log --since='2025-08-01' --format='%h %ad %s' --date=short -- packages/dsh-ssh packages/dsh-task-board-ssh | grep -iE '^[0-9a-f]+ [0-9-]+ fix' | wc -l
```

实际计数：118 条（与矩阵行数一致；较上一版 109 条新增 9 条，含 2026-12-18 至 2026-12-19 的 8 条及此前遗漏的 2a50c96c7）。

覆盖状态计数：

- total: 118
- new-pbt: 21
- existing-test: 69
- ui-needs-browser: 26
- by-lead: 2

状态定义：`new-pbt` 由本任务新增的确定性属性测试覆盖；`existing-test` 由仓库现有行为测试或门禁脚本覆盖；`ui-needs-browser` 为 CSS/DOM 布局与交互，需真实浏览器视口验证；`by-lead` 为 Lead 正在改的 `session-parser.ts` / `remote-scripts.ts` / `manager.ts` 内部实现，由 Lead 覆盖。

## 修复清单

| commit | 日期 | 主题 | bug 类 | 覆盖状态 | 测试文件与用例名 / 理由 |
| --- | --- | --- | --- | --- | --- |
| 0ad28c35b | 2026-12-19 | fix(dsh-ssh): settle orphaned remote turns when the host bridge is unavailable | 宿主桥不可用时孤儿远程回合仍显示运行中 | new-pbt | tests/bugfix-pbt-recent-fixes.spec.ts「operator resolving orphaned turn liveness across host bridge states gets exact running flags on summaries and pages」「operator running a local fallback turn on a bridge-dead device keeps running until cancel then settles idle」「operator watching an unchanged open log turn receives an empty running=false delta when the host bridge dies」；既有 tests/remote-projects-manager.spec.ts「operator watching a remote turn whose host bridge died sees the session settle to idle without a log change」；tests/remote-projects-ui.spec.tsx「operator watching a running remote turn sees the sidebar spinner and stop control clear when the host turn settles idle」 |
| 6a03ea9ce | 2026-12-19 | fix(dsh-ssh): keep sidebar remote row spinner in sync with live turns | 实时回合期间侧栏远程行转圈不同步 | new-pbt | tests/bugfix-pbt-recent-fixes.spec.ts「operator keeping sidebar spinner in sync with live turns sees running mirror across start, lagging sync, failure and completion」（经 RemoteProjectsController 公开快照观测）；既有 tests/remote-projects-ui.spec.tsx「operator sending a prompt in an open remote session sees the sidebar row spin until the turn clears」「operator streaming the first turn of a remote draft sees the new sidebar row spin while the device summary lags」 |
| 89f98c7e1 | 2026-12-19 | fix(dsh-ssh): emit turn stream heartbeats to avoid remote idle timeouts | 远程回合静默期缺少心跳导致空闲超时 | new-pbt | tests/bugfix-pbt-recent-fixes.spec.ts「operator streaming silent host bridge turns receives heartbeats only while unfinished and never after done」「operator parsing launcher heartbeat lines ignores them without disturbing session or final events」（seed 0x5b601, 200 runs）；既有 tests/host-turn-server.spec.ts「operator streaming a prompt that stays silent through a long tool wait receives heartbeat frames until the turn ends」；tests/remote-turn-launcher.spec.ts「operator waiting through a long silent tool step receives heartbeat lines so the stream idle timer keeps resetting」 |
| da0967fc8 | 2026-12-19 | fix(dsh-ssh): run non-bridge turns on sdk-preset and keep composer errors visible | 非桥接回退未用 sdk-preset 且发送错误被快照清除 | new-pbt | tests/bugfix-pbt-recent-fixes.spec.ts「operator building sdk-preset turn commands and stdin gets sdk-preset launcher and lossless config and images」（seed 0x5b602, 250 runs）、「operator evaluating sdk-preset version ranges matches comparator semantics on supported comparators」（seed 0x5b603, 300 runs）、「operator experiencing send failures keeps composer errors across background snapshots until dismissed or retried」；既有 tests/remote-turn-launcher.spec.ts（sdk-preset JSON-RPC 与版本范围用例）、tests/remote-projects-ui.spec.tsx「operator seeing a send failure keeps the composer error visible across background snapshots until dismissed」；错误条 CSS 视觉属 ui-needs-browser 范畴 |
| a7ac777ba | 2026-12-19 | fix(dsh-ssh): refine sidebar device selector and dropdown UX | 侧栏设备选择器与下拉菜单对齐/交互缺陷 | ui-needs-browser | 菜单材质、键盘遍历、行填充选中态与 CSS 变量布局需真实浏览器视口验证；纯几何函数 computeSidebarMenuFrame 已由 tests/bugfix-pbt-recent-fixes.spec.ts「operator computing sidebar menu frames gets bounded integer geometry across arbitrary viewports and sidebars」（seed 0x5b604, 400 runs）覆盖；替代验证为 tests/remote-projects-ui.spec.tsx「operator computing sidebar menu frame keeps the dropdown aligned to the row and bounded by sidebar and viewport」「operator using the sidebar device menu sees pinned footer actions, distinct status labels, and keyboard focus handling」 |
| 3dc7db3a1 | 2026-12-19 | fix(dsh-ssh): keep sidebar session metadata on one line | 会话元数据在原生主题下折成第二行 | ui-needs-browser | 单行 28px 行高、38%/40% 最大宽度与省略号属 CSS 布局，jsdom 不计算布局；替代验证为 tests/session-meta-ui.spec.tsx「operator scanning the local sidebar sees single-line inline metadata with the hostname hidden by default and revealed live」「operator scanning the local and remote session lists sees metadata styles that never reserve a second line」 |
| 4bbe84fd2 | 2026-12-18 | fix(dsh-ssh): use native StateDot spinner on sidebar remote session rows | 远程会话行自绘黄点且归档行也显示转圈 | ui-needs-browser | StateDot 视觉样式与 visually-hidden 布局需浏览器验证；DOM 结构与条件渲染已由 tests/session-meta-ui.spec.tsx「operator sees native ongoing spinner on running remote rows and blank slot on idle or archived rows」覆盖 |
| 13fa8ed2c | 2026-12-18 | fix(ssh): close invariant counterexamples in store, stream, jump and task-board parsers | store 内部形状、stderr 截断标记、jump 空白、启动器整数与别名文法反例 | new-pbt | tests/bugfix-pbt-recent-fixes.spec.ts「operator parsing jump specs, launcher status and host aliases rejects whitespace, non-integers and option-like aliases」（seed 0x5b605/0x5b606）、「operator streaming stderr over the byte cap gets truncated=true and bounded stderr bytes」（40 组固定种子序列）、「operator reading a store with malformed inner fields gets empty lists and an intact corrupt backup」；既有 tests/store-corrupt-shape.spec.ts、tests/invariants-parsers.spec.ts、tests/invariants-stream.spec.ts、packages/dsh-task-board-ssh/tests/invariants-core.spec.ts |
| 2a50c96c7 | 2026-12-18 | fix(dsh-ssh): keep sidebar controls inline and compact metadata | 侧栏设备控件换行与本机设备名默认显示/元数据位置 | ui-needs-browser | 侧栏 flex 行内联与紧凑元数据布局需浏览器视口验证；showLocalDeviceName 默认值与 volatile 行为由 tests/announce-default.spec.ts、tests/settings-surfaces.spec.ts「operator editing terminalFontFamily, connectTimeoutMs, or showLocalDeviceName never tears down routes, upgrade, or tools」覆盖，DOM 位置与开关由 tests/session-meta-ui.spec.tsx「operator scanning the local sidebar sees single-line inline metadata with the hostname hidden by default and revealed live」覆盖 |
| 7e5762609 | 2026-12-18 | fix(dsh-ssh): support remote agent presets on headless fallback | 远程 agent preset 在 headless 回退中丢失 | by-lead | 修复主体在 Lead 正在改的 manager.ts / remote-scripts.ts / session-parser.ts 与 preset-overlay.ts，依赖内部协议，由 Lead 覆盖；同提交 HeroRemoteControls 属 UI，替代验证为 tests/remote-projects-ui.spec.tsx 既有挂载用例 |
| e92e4cda4 | 2026-12-18 | fix(dsh-ssh): make remote hero controls follow the remote device | Hero 远程控件不随选中设备切换 | ui-needs-browser | 控件随设备切换的渲染与弹层布局需浏览器交互；宿主 host-turn/manager/remote-scripts 改动位于 Lead 文件由 Lead 覆盖；替代验证为 tests/remote-projects-ui.spec.tsx「operator selecting a remote device from the New Session hero dropdown...」 |
| 56c3e7ada | 2026-12-18 | fix(dsh-ssh): resolve macOS pnpm and fnm node bins on remote probes | macOS 远端探测找不到 pnpm/fnm node | existing-test | tests/remote-session-parser.spec.ts「operator with system node still discovers dsh installed under nvm, fnm, pnpm, bun, yarn, or asdf paths」 |
| a01b48553 | 2026-12-18 | fix(dsh-ssh): stay on home after remote workspace pick and route hero submit | 远端工作区选择后跳走 / Hero 提交路由错误 | ui-needs-browser | Hero 提交手势依赖 DOM 键盘/点击事件与官方输入框；替代验证为 tests/remote-projects-ui.spec.tsx「operator submitting the hero composer with a remote workspace selected sends to that remote project instead of a local session」 |
| a1b70b29c | 2026-12-18 | fix(dsh-ssh): list selected remote device projects in hero workspace picker | Hero 工作区选择器不列远端项目 | ui-needs-browser | 选择器列表、搜索与添加属 UI 交互与布局；替代验证为 tests/remote-projects-ui.spec.tsx「operator selecting a remote hero device sees that device projects in the workspace picker and can open or add one」 |
| e20bdce3f | 2026-12-18 | fix(dsh-ssh): limit hero device menu to device selection | Hero 设备菜单混入项目选择 | ui-needs-browser | 菜单内容与布局；替代验证为 tests/remote-projects-ui.spec.tsx「operator selecting a remote device from the New Session hero dropdown targets the hero without duplicating project selection」 |
| 633abd5b9 | 2026-12-18 | fix(dsh-ssh): dedupe live turn activity and fold it into the running process | 实时回合活动与耐久日志重复/未并入运行过程 | existing-test | tests/remote-projects-ui.spec.tsx「operator watching a running remote turn sees live tools inside the running process block without a premature usage footer」 |
| a45931bf2 | 2026-12-18 | fix(dsh-ssh): keep right sidebar guide scrollable and clarify side fork | 右侧栏引导页不可滚动 / 侧边对话文案 | ui-needs-browser | CSS 滚动布局与文案，jsdom 无布局；需浏览器视口验证 |
| ba415ebd2 | 2026-12-18 | fix(dsh-ssh): interleave flat session rows wrapped by hover cards | 悬停卡片包裹后平铺会话行交错顺序错 | new-pbt | tests/bugfix-pbt-sidebar-order.spec.ts C1/C2（seed 0x5b301/0x5b302） |
| c7bca41bc | 2026-12-18 | fix(dsh-ssh): mirror native chat chrome and right sidebar for remote sessions | 远程会话未镜像本机聊天 chrome/右侧栏 | ui-needs-browser | 聊天 chrome 与右侧栏 DOM 结构/样式；宿主 host-turn/manager/remote-scripts/session-parser 改动由 Lead 覆盖；替代验证为 tests/remote-projects-ui.spec.tsx 既有会话视图用例 |
| 3a46f6f17 | 2026-12-18 | fix(dsh-ssh): render remote context injections and tool inputs cleanly | 上下文注入与工具输入渲染错乱 | existing-test | tests/remote-session-parser.spec.ts「operator reading a session log sees injected system reminders as context rows and compaction checkpoints as compaction」；tests/remote-projects-ui.spec.tsx「operator viewing a remote session sees injected context as a collapsed row and clean tool summaries/inputs」 |
| 90503d1e0 | 2026-12-18 | fix(dsh-ssh): drive remote turns through owning host with queue and steer | 远程回合未走所属宿主 / 缺排队与插话 | existing-test | tests/host-turn-server.spec.ts「operator steering or cancelling a running host session uses the host controller instead of spawning a turn」；tests/remote-projects-ui.spec.tsx「operator typing while a remote turn runs can queue or steer from the composer」 |
| e3f588a1e | 2026-12-18 | fix(dsh-ssh): interleave local and remote flat sessions by recent update | 本地与远端平铺会话未按最近更新交错 | new-pbt | tests/bugfix-pbt-sidebar-order.spec.ts C1/C2 |
| a27a0e7df | 2026-12-18 | fix(dsh-ssh): support remote prompt images, host skills, and live sidebar refresh | 远端提示图片、宿主技能与侧栏实时刷新缺失 | existing-test | tests/remote-projects-manager.spec.ts（prompt image 与清单）；tests/remote-projects-routes.spec.ts（skills 与 image 路由）；tests/remote-projects-ui.spec.tsx（粘贴图片与 / 技能） |
| 90d1e7c91 | 2026-12-18 | fix(dsh-ssh): polish device scope placement and remote project discovery | 设备作用域放置与远端项目发现打磨 | ui-needs-browser | 设备下拉、侧栏与输入框的视觉/交互；remote-scripts 探测由 Lead 覆盖；替代验证为 tests/remote-projects-ui.spec.tsx 既有设备菜单用例 |
| 966788231 | 2026-12-17 | fix(dsh-ssh): harden remote image env fallback, decoding, and referrer headers | 远端图片环境回退、解码与 referrer 加固 | by-lead | 修复主体在 Lead 的 manager.ts / remote-scripts.ts（图片回退与解码）；routes 侧图片安全由 tests/remote-projects-routes.spec.ts「operator requesting /projects/image receives verified PNG bytes with sandbox headers and rejects unsafe paths」覆盖，内部细节由 Lead 覆盖 |
| cf7328342 | 2026-12-17 | fix(dsh-ssh): resolve L2 audit findings for remote composer and project search | 远程输入框与项目搜索 L2 审计缺陷 | existing-test | tests/remote-projects-ui.spec.tsx（native composer、@ 文件搜索、skills）；tests/remote-projects-manager.spec.ts（文件匹配） |
| 7efa83423 | 2026-12-17 | fix(dsh-ssh): polish sidebar delta sync, unsubscribe dedupe, and read-only composer | 侧栏增量同步/退订去重/只读输入框 | existing-test | tests/remote-projects-ui.spec.tsx「operator leaving a remote session or filtering devices updates local region visibility, unsubscribes WS, and clears highlight」 |
| da92804bd | 2026-12-17 | fix(dsh-ssh): address L2 acceptance defects in remote project aggregation | 远程项目聚合 L2 验收缺陷（多宿主/侧栏/路由） | existing-test | tests/remote-projects-manager.spec.ts、tests/remote-projects-routes.spec.ts、tests/remote-projects-ui.spec.tsx 的聚合与拒绝用例 |
| 9bf9207d2 | 2026-12-12 | fix: support Harness 0.3 execution hosts | Harness 0.3 执行宿主兼容 | existing-test | tests/session-activity.spec.ts、tests/tool-surface.spec.ts；tests/host-agent-surface.spec.ts |
| 0f27a9b76 | 2026-12-10 | fix(ssh): keep host metadata readable without keychain | 无钥匙串时主机元数据不可读 | existing-test | tests/secret-vault.test.ts「user without a keychain can read legacy host metadata without migrating plaintext」「user without a keychain can read encrypted host metadata without decrypting」；新 PBT A7/A8 补信封校验 |
| f5e4b2c1c | 2026-12-08 | fix(review): resolve P0/P1/P2 findings from full-branch regression audit | 下载上限/暂存清理与 SFTP 回归缺陷 | existing-test | tests/routes.test.ts（下载暂存与上限用例）；tests/engine.test.ts（SFTP 通道与传输） |
| cd4eb03aa | 2026-12-08 | fix(core): harden roster revocation, ssh download caps, concurrent usage probes and market fetch | SSH 下载上限等并发/资源加固 | existing-test | tests/routes.test.ts（分块上传上限、下载 0600 暂存）；tests/engine.test.ts（传输通道释放） |
| f5be7a915 | 2026-11-29 | fix(sdk): fix win-bash alpha.3 replacement, host-sdk pinning, README floors, and satellite pins | SDK 依赖钉扎/README 下限/卫星仓指针 | existing-test | 无运行时行为；由 scripts/family-dsh-engines.test.mjs、scripts/family-host-dependencies.test.mjs 与 docs:check 门禁覆盖 |
| 5dcde41ca | 2026-11-27 | fix(ssh): handle local tunnel errors before channel open | 通道打开前的本地隧道错误未处理 | existing-test | tests/tunnel-dead-link.test.ts（本地监听失败/回滚/死链退役用例） |
| 1d1f3a627 | 2026-11-26 | fix(ssh): take the download filename from the remote path with POSIX rules | 下载文件名未按 POSIX 规则取远端 basename | existing-test | tests/routes.test.ts「operator downloading a file with control chars in basename gets sanitized header and clean staging after abort」「serves the file with content-disposition」 |
| 746304626 | 2026-11-22 | fix(ssh): fix client form clearing, duplicate host fetches, scrollback replay, and tunnel/transfer error handling | 客户端表单清理、重复拉取、回放与错误处理 | existing-test | tests/host-form-dialog.test.tsx、tests/panel-hosts.test.tsx、tests/panel-terminal-tabs.test.tsx、tests/panel-tunnels.test.tsx、tests/api-client-404.test.ts |
| 50525d131 | 2026-11-22 | fix(ssh): preserve cluster errors, guard tunnel channel and in-flight lifecycles, and clean up proxy timers | 集群错误丢失、隧道/在途生命周期与代理计时器 | existing-test | tests/engine-cluster.test.ts「captures per-host failures as failed results」；tests/proxy-command.test.ts「surfaces contextual errors without unhandled EPIPE when writing to a dead command」「operator: cleans up escalation timer on normal exit and deduplicates repeated stdin errors」；tests/tunnel-dead-link.test.ts |
| 2f4aa853f | 2026-11-22 | fix(ssh): prevent store cache corruption, batch ssh-config import, and harden host PATCH and download cleanup | store 缓存损坏、ssh-config 批导入、PATCH/下载清理 | existing-test | tests/store.test.ts「serves repeated reads consistently and notices external rewrites」；tests/routes.test.ts（PATCH 与下载清理） |
| e6fbc7300 | 2026-11-22 | fix(ssh): create nested remote dirs on recursive upload and fix SFTP speed calculation | 递归上传未建嵌套远端目录 / SFTP 速度计算错 | existing-test | tests/engine.test.ts「operator recursively uploading nested subdirectories creates every parent dir once and caches prefixes」「operator ensuring an already-existing deep remote directory pays a single stat RTT」「operator receives instantaneous window speedBps instead of cumulative decay during SFTP transfers」 |
| b0a8dc35d | 2026-11-22 | fix(ssh): unblock terminal backpressure resume and bound UTF-8 scrollback in O(1) | 终端背压恢复与 UTF-8 滚动缓冲界限 | existing-test | tests/terminal-sessions.test.ts「operator sees split multi-byte UTF-8 chunks decoded intact and bounded by UTF-8 byte length」「appendOutput caps bytes and never splits a surrogate pair」；既有 PBT tests/utf8-stream-pbt.spec.ts |
| f5f873f9a | 2026-11-22 | fix(ssh): close connectClient hang, in-flight pool races, and split UTF-8 decoding | connectClient 挂起、连接池在途竞态与 UTF-8 拆分解码 | existing-test | tests/connection-pool.test.ts（在途 acquire/dispose/abort 与首错销毁）；既有 PBT tests/utf8-stream-pbt.spec.ts |
| 49dded398 | 2026-11-22 | fix(ssh): preserve live routes and terminal sessions across unrelated volatile config updates | 无关 volatile 配置变更重建路由/终端会话 | existing-test | tests/settings-surfaces.spec.ts「operator editing terminalFontFamily or connectTimeoutMs never tears down routes, upgrade, or tools」 |
| 1d40ffa37 | 2026-11-22 | fix(lint): clear the three static-check errors in task-board-ssh and dsh-ssh | 静态检查错误（api/target/tools） | existing-test | 无行为变更；由 pnpm lint 与 tests/core-target.spec.ts、tests/tool-surface.spec.ts 覆盖 |
| 627af1870 | 2026-11-20 | fix(task-board-ssh): declare the SDK packages and schemastery its sources and tests import | task-board-ssh 缺失 SDK/schemastery 依赖声明 | existing-test | 清单修复；由 pnpm runtime-deps:check 与依赖门禁覆盖 |
| 7f4b5f0a3 | 2026-11-20 | fix(task-board-ssh): close review findings across launcher, engine, workspace and client seats | 启动器/引擎/工作区/客户端席位评审缺陷合集 | new-pbt | tests/bugfix-pbt-ledger-and-payload.spec.ts D1-D3；tests/bugfix-pbt-logs.spec.ts E1-E2；tests/bugfix-pbt-input-and-launcher.spec.ts G3/G4/G7-G9；tests/bugfix-pbt-target-and-settings.spec.ts H3/H5/H6；其余并发宿主状态由既有 tests/host-*.spec.ts 覆盖 |
| 63cdeffb9 | 2026-11-19 | fix(ssh): keep the sshd harness log sink open for the child's lifetime | 测试夹具 sshd 日志 sink 生命周期 | existing-test | tests/service.test.ts「operator stopping the real sshd harness gets its stderr sink closed and sandbox removed before stop() settles」 |
| b4ad7d413 | 2026-11-20 | fix(security): honor Host trust for proxied APIs (#2073) | 代理 API 未尊重 Host 信任边界 | new-pbt | tests/bugfix-pbt-loopback-and-socket.spec.ts B2/B3；既有 tests/routes.test.ts 代理准入用例 |
| 77a59dc1e | 2026-11-20 | fix(i18n): localize Codex and fall back to English (#2075) | Codex 本地化缺失与英文回退 | existing-test | tests/locales-runtime.spec.ts；tests/client-seats.spec.ts「user reading the catalog gets the same keys and placeholders in zh and en」 |
| 80604e58e | 2026-11-19 | fix(task-board-ssh): keep a card address out of git's option parser | 卡片仓库地址落入 git 选项位 | new-pbt | tests/bugfix-pbt-queue-and-workspace.spec.ts F6 |
| 4ff39da50 | 2026-11-19 | fix(task-board-ssh): let the row switch itself off, and finish a cancel properly | 关闭扩展行残留 / cancel 收尾不完整 | existing-test | tests/host-wiring.spec.ts「operator switching the extension off loses its tools, its interception and its polling, and switching it back rebuilds them」；tests/host-cancel.spec.ts「operator cancelling from the card surface stops the run, keeps no verdict and leaves the card in the todo column」；新 PBT D4/D6 补账本清理 |
| 3bd58ac63 | 2026-11-19 | fix(task-board-ssh): refuse git sources git would read as options | git 仓库地址/起始分支被读成选项 | new-pbt | tests/bugfix-pbt-target-and-settings.spec.ts H2；既有 tests/cross-platform-and-git-pbt.spec.ts |
| 463d721b8 | 2026-11-19 | fix(task-board-ssh): let a starting run own its verdict until the start answers | 启动中的 run 在 start 回应前失去裁决权 | existing-test | tests/host-run.spec.ts「operator replaying the start of a live run leaves one remote process behind」「operator whose placement outlasts one poll tick keeps the run instead of reading it as lost」 |
| 30b80f73b | 2026-11-19 | fix(task-board-ssh): replace the installed launcher instead of rewriting it | 安装启动器时原地改写而非原子替换 | new-pbt | tests/bugfix-pbt-input-and-launcher.spec.ts G7；既有 tests/core-launcher.spec.ts「operator installing over whatever sits at the launcher path replaces it instead of writing through it」 |
| a8b91529d | 2026-11-19 | fix(task-board-ssh): close the empty-log hole and lift the chip contrast | 空日志缺口 / 徽标对比度 | new-pbt | 空日志边界由 tests/bugfix-pbt-logs.spec.ts E3-E6（窗口交付/截断/空帧/可见窗）覆盖；对比度为 CSS 视觉项，需浏览器验证 |
| 5a366f4d8 | 2026-11-19 | fix(task-board-ssh): resolve both services structurally instead of augmenting Context | 服务解析方式（结构化解析替代 Context 增广） | existing-test | tests/host-wiring.spec.ts「operator whose host serves neither service sees the row start clean and attach only when both arrive」；tests/client-host-contract.spec.ts |
| a5b235c75 | 2026-11-19 | fix(task-board-ssh): hand a freed host slot to the card that waited | 释放的宿主槽位未交给等待卡片 | new-pbt | tests/bugfix-pbt-queue-and-workspace.spec.ts F1/F2/F3；既有 tests/host-queue.spec.ts「operator taking a running card away frees its slot for the card that waited」 |
| 69aff39f4 | 2026-11-19 | fix(ssh): keep the dshSsh provision stable across unrelated settings edits | 无关设置编辑导致 dshSsh 服务面重建 | existing-test | tests/service.test.ts「operator changing an unrelated setting keeps the dependent scope and its face loaded」 |
| 56b81a665 | 2026-10-23 | fix(dsh-ssh): make the SSH connection timeout configurable (#1931) (#1932) | SSH 连接超时不可配置 | existing-test | tests/connection-pool.test.ts「operator gets a 30 s default pre-ready ceiling instead of the previous 15 s」「threads EngineOptions timeouts into the ssh2 connect config」「operator applies a settings edit to the connection ceiling of later connections」 |
| 6a0652313 | 2026-10-20 | fix(shared): 让被转发的回环上游请求可被显式信任 (#1918) | 被转发的回环上游请求无法显式信任 | new-pbt | tests/bugfix-pbt-loopback-and-socket.spec.ts B1/B2 |
| 3fa993f72 | 2026-10-20 | fix(dsh-ssh): submit agent auth when the agent path is empty (#1910) | agentPath 为空时不提交 agent 认证 | existing-test | tests/host-form-dialog.test.tsx（空 agent 路径仍提交）；tests/connection-pool.test.ts「member leaving the agent path empty on Windows connects through the native OpenSSH pipe (#1910)」；新 PBT A3 补归一化性质 |
| 78fe96592 | 2026-10-19 | fix(remote-web-ui): refuse a forwarded request as loopback (#1906) | 转发请求被当作 loopback | new-pbt | tests/bugfix-pbt-loopback-and-socket.spec.ts B1/B2 |
| 4ed33f348 | 2026-10-08 | fix(ssh): a dead SSH link retires its port-forward tunnel instead of crashing the host (#1840) | SSH 死链导致宿主崩溃而非退役隧道 | existing-test | tests/tunnel-dead-link.test.ts（10 个死链/隧道退役用例） |
| 3f90d1559 | 2026-10-02 | fix(ssh): dial the terminal at the shell-owned Host in the desktop app | 桌面版终端 socket 未走外壳公布的 Host | new-pbt | tests/bugfix-pbt-loopback-and-socket.spec.ts B4；既有 tests/terminal-socket-url.test.ts |
| cbb4fe3cf | 2026-09-29 | fix(web): resolve the open issue batch 1743, 1744, 1745, 1746, 1748 and 1751 | 终端 socket URL 与 404 引导等 issue 批次 | new-pbt | tests/bugfix-pbt-loopback-and-socket.spec.ts B4；既有 tests/terminal-socket-url.test.ts、tests/api-client-404.test.ts |
| 97bcd4e61 | 2026-09-27 | fix(client): resolve layout injection in skill-explorer, 0.1.7 settings in usage, and fence error in task-board | 客户端布局注入异常 | existing-test | tests/remote-projects-ui.spec.tsx「operator mounting the plugin registers sidebar device selector, hero option, remote hero workspace shadow, and central remote session view in the real SlotCore」 |
| 4d5d4e075 | 2026-09-25 | fix(shared): replay a family mount refused while its holder still lives | 持有者仍存活时被拒绝的挂载丢失（需排队重放） | new-pbt | tests/bugfix-pbt-mount-once.spec.ts（3 个重放/死等待者/异常释放用例）；既有 tests/host-wiring.spec.ts mountOnce 用例 |
| 62450aede | 2026-09-23 | fix(host): request identity encoding from every remote fetch | 远端 fetch 未请求 identity 编码 | existing-test | shared/tests/http.spec.ts「withIdentityEncoding」两条；各宿主使用方测试 |
| fe4d1a98e | 2026-09-23 | fix(deps): clear the 14 open Dependabot alerts | Dependabot 依赖告警 | existing-test | 无运行时行为；依赖清单与 CI 依赖检查覆盖 |
| 0520e8a47 | 2026-09-18 | fix(sidebar): align entry rows with the shell panel rows and drop the usage row | 侧栏入口行与 shell 面板行对齐、去掉 usage 行 | ui-needs-browser | CSS 行高/间距与折叠布局，jsdom 无布局；需浏览器验证 |
| f9f1974eb | 2026-09-13 | fix(dsh-ssh): align the sidebar entry gap with the sibling rows | 侧栏入口间距对齐 | ui-needs-browser | 纯 CSS 间距，需浏览器计算样式验证 |
| e92a7f567 | 2026-09-11 | fix(ssh): capture child stdin EPIPE and preserve ProxyCommand error context | 子进程 stdin EPIPE 与 ProxyCommand 错误上下文 | existing-test | tests/proxy-command.test.ts「surfaces contextual errors without unhandled EPIPE when writing to a dead command」「operator: cleans up escalation timer on normal exit and deduplicates repeated stdin errors」 |
| 5928812db | 2026-09-08 | fix(dsh-ssh): require at least one target selector in ssh_cluster (#1417) | ssh_cluster 未要求选择器 | existing-test | tests/engine-cluster.test.ts「rejects cluster execution when no selectors are provided」；tests/tools.test.ts |
| 3a64c9cf7 | 2026-09-04 | fix(skins,settings,web-all,task-board): resolve issues #1368, #1370, #1372, and #1359 | settings installSection 兼容回退 | existing-test | tests/settings-surfaces.spec.ts（生成设置页、volatile 写入与表面重建用例） |
| a25bb9583 | 2026-08-31 | fix(plugins): resolve open issues #1296 #1305 #1304 #1313 #1301 | 侧栏/面板 issue 批次 CSS | ui-needs-browser | panel.module.css 布局与视觉，需浏览器验证 |
| 170b3df31 | 2026-08-31 | fix(i18n): route the family sidebar rows through the SDK locale runtime | 侧栏行文案未走 SDK locale 运行时 | existing-test | tests/locales-runtime.spec.ts「operator switching language sees the row label resolve through the registry」 |
| f97c84bec | 2026-08-28 | fix(dsh-ssh): restore default enablement in aggregate and enhance 404 guidance | 聚合默认启用被关 / 404 引导缺失 | existing-test | tests/announce-default.spec.ts；tests/api-client-404.test.ts「translates 404 responses into clear disabled plugin message」 |
| 5567541c0 | 2026-08-26 | fix(ssh): complete mock TerminalConnection in terminal tests | 终端测试 mock 不完整 | existing-test | 测试夹具修复；由 tests/panel-terminal.test.tsx、tests/panel-terminal-font.test.tsx 覆盖 |
| e0fa9dea6 | 2026-08-25 | fix: resolve cross-platform path separator and permission differences for Windows and macOS | Windows 路径分隔符差异 | existing-test | POSIX 本机无法复现 win32 relative 分隔符；由 tests/engine.test.ts「walkLocalDir collects every file recursively」与 Windows CI 覆盖（列在无法属性化项） |
| bb05ccb53 | 2026-08-24 | fix(telemetry): skip heartbeats from automated browsers (navigator.webdriver) | 自动化浏览器心跳污染实例计数 | new-pbt | tests/bugfix-pbt-telemetry.spec.ts（seed 0x5b501；webdriver 跳过且不落 visitor/day 键；正常浏览器仍建 visitor 并等待成功） |
| f1b735b18 | 2026-08-23 | fix(web-ui-all): scope touch targets to narrow screens | 窄屏触控目标范围 | ui-needs-browser | 媒体查询与触控尺寸，需浏览器视口验证 |
| 628d50026 | 2026-08-23 | fix(web-ui-all): improve narrow-screen shell layout | 窄屏 shell 布局 | ui-needs-browser | 响应式布局，需浏览器视口验证 |
| 059b5edf0 | 2026-08-23 | fix(ui): normalize sidebar entry sizing and collapsed selection shape | 侧栏入口尺寸与折叠选中形状规范 | ui-needs-browser | CSS 视觉规范，需浏览器计算样式验证 |
| 548ee1c31 | 2026-08-22 | fix(ssh): emit panel semantic attrs for skin targeting | 面板缺少语义属性锚点 | existing-test | tests/panel-shell.test.tsx「tags the panel root with the ssh plugin marker」「tags the tab bar as the tab-bar part」；tests/native-panel-registry.spec.ts「operator sees the page keep the semantic anchor and plugin marker」 |
| 673e4aa09 | 2026-08-22 | fix(ssh): scope ssh_* agent tools to remote hosts (refs #760) | ssh_* agent 工具未按远端范围可见 | existing-test | tests/tool-surface.spec.ts「user in a remote session reaches ssh_list, ssh_exec, and ssh_cluster while local-path and loopback tools stay local-only」 |
| bfc0fd7cc | 2026-08-22 | fix(ssh): drop late async setState after HostsTab unmount (#936) | HostsTab 卸载后异步 setState | existing-test | tests/panel-hosts.test.tsx「a listHosts promise settling after unmount never reaches setState」 |
| b2e8fae16 | 2026-08-22 | fix(packages): declare minimum compatible DSH runtime (#754) | 未声明最低兼容 DSH 运行时 | existing-test | 由 scripts/family-dsh-engines.test.mjs 门禁覆盖 |
| 62ef7fe8f | 2026-08-21 | fix(ssh): align and enlarge sidebar entry (#872) (#892) | 侧栏入口对齐与放大 | ui-needs-browser | CSS 尺寸/对齐，需浏览器视口验证 |
| 500e89a54 | 2026-08-21 | fix(ssh,desktop-launcher,settings): honor DSH_HOME for data paths (#802) (#894) | 数据路径未尊重 DSH_HOME | new-pbt | tests/bugfix-pbt-host-and-trust.spec.ts A6（resolveDshHome 绝对路径、空白回退、相对路径，seed 0x5b106） |
| c79f7edef | 2026-08-21 | fix(plugins): default announceToAgent to false and expose a liangshen settings switch (#839) | announceToAgent 默认应为 false | existing-test | tests/announce-default.spec.ts（默认 false、显式 true 保留） |
| 0a8834bd1 | 2026-08-19 | fix(ssh): surface server error messages and reject empty create passwords | 未显示服务端错误 / 空创建密码可提交 | existing-test | tests/api-client-404.test.ts（错误消息透传）；tests/host-form-dialog.test.tsx（空密码校验） |
| de5d3a870 | 2026-08-19 | fix(ssh): make connection probe work on Windows targets | 连接探测在 Windows 目标上失败 | existing-test | tests/engine.test.ts「uses a cross-platform command to probe connectivity」「reports a working connection」 |
| e5f6b3606 | 2026-08-19 | fix(ssh): refit terminal on container resize so the last line stays visible | 容器尺寸变化后终端未 refit，最后一行不可见 | ui-needs-browser | xterm 尺寸与容器布局需浏览器/ResizeObserver 验证，jsdom 无布局 |
| c134e8c6f | 2026-08-19 | fix(ssh): guard HostsTab load setState against post-unmount settle | HostsTab 加载完成后卸载竞态 | existing-test | tests/panel-hosts.test.tsx「a listHosts promise settling after unmount never reaches setState」「a testHost promise settling after unmount never reaches setState」 |
| 7106f0df4 | 2026-08-19 | fix(ssh): make the web terminal font configurable (#577) | Web 终端字体不可配置 | existing-test | tests/terminal-font.test.ts；tests/panel-terminal-font.test.tsx |
| 63c6716c4 | 2026-08-18 | fix(ssh): close already-connected hops when a middle ProxyJump hop fails | ProxyJump 中间跳失败后已连接跳未关闭 | existing-test | tests/connection-pool.test.ts「ends already-connected hops when a middle-hop connect fails」 |
| 7fbd3f2fd | 2026-08-18 | fix(ssh): keep SFTP transfer staging private (0700 dir, 0600 files) | SFTP 传输暂存未保持私有权限 | existing-test | tests/routes.test.ts「keeps the staging directory private (0700)」「stages the download in a 0600 file」 |
| 9f077754c | 2026-08-17 | fix(ssh): end capped-upload response after staging cleanup (test flake) | 超限上传在暂存清理前不结束响应 | existing-test | tests/routes.test.ts「enforces the byte cap for chunked uploads with no content-length」 |
| 3d4ada1df | 2026-08-17 | fix(ssh): never follow symlinks in recursive upload walks | 递归上传遍历跟随符号链接 | existing-test | tests/engine.test.ts「walkLocalDir skips symlinks (a link cycle must not recurse forever)」 |
| 03ecccd75 | 2026-08-17 | fix(ssh): enforce the upload byte cap on the actual stream, not just content-length | 上传字节上限只看 content-length | existing-test | tests/routes.test.ts「enforces the byte cap for chunked uploads with no content-length」 |
| 958a461b1 | 2026-08-17 | fix(ssh): make the documented mid-flight reconnect actually retry | 文档承诺的运行中重连未真正重试 | existing-test | tests/engine.test.ts「retries a mid-flight failure on a fresh connection within the attempt budget」 |
| 89ae1d275 | 2026-08-17 | fix(ssh): stop one tunnel without killing sibling tunnels' shared connection | 停止一条隧道误杀同连接兄弟隧道 | existing-test | tests/engine.test.ts「stopping one tunnel keeps sibling tunnels on the same alias forwarding」；tests/engine-modules.test.ts「stopAllTunnels stops only the matching alias and clears the registry」 |
| 2de5f9098 | 2026-08-17 | fix(ssh): drop pooled connection and tunnels when a host is deleted or reconfigured | 删除或重配主机后池连接/隧道未释放 | existing-test | tests/connection-pool.test.ts「dropAlias closes the pooled connection so the next exec reconnects」；tests/routes.test.ts（PATCH 丢弃连接） |
| 290a9d237 | 2026-08-17 | fix(aggregate,host): namespace bundle row ids and dedup host mounts | 聚合行 id 命名空间与宿主重复挂载 | existing-test | tests/host-wiring.spec.ts「operator whose profile mounts the plugin twice sees the provider admitted once via mountOnce」；scripts/aggregate.mjs --check；新 PBT mount-once 补重放 |
| 603ebecdf | 2026-08-16 | fix(task-board,ssh): keep return actions visible (#289) | 面板激活时返回操作不可见 | ui-needs-browser | 可见性与层级布局，需浏览器视口验证 |
| 40bcaa440 | 2026-08-16 | fix(ssh): honor EngineOptions timeouts in the ssh2 connect config | EngineOptions 超时未传入 ssh2 连接配置 | existing-test | tests/connection-pool.test.ts「threads EngineOptions timeouts into the ssh2 connect config」 |
| 61153871f | 2026-08-16 | fix(ssh): mount the panel in the centerCol layout, not only the legacy pane attribute (#243) | 面板只挂旧 pane 属性，未挂 centerCol 布局 | existing-test | tests/native-panel-registry.spec.ts「operator sees the SSH panel occupy the keyed main seat and a list row seat」；tests/panel-shell.test.tsx |
| b81a115f7 | 2026-08-15 | fix(ssh): keep an error listener and destroy failed connections in connectClient (#224) | 连接失败后缺 error 监听/未销毁连接 | existing-test | tests/connection-pool.test.ts「destroys the client on the first error and ignores a second error emission」 |
| 580e3364e | 2026-08-15 | fix(web-ui-all,skins): resolve aggregate patch children as peers and stop peer-installing SDK singletons (#147 #135 #149) | 聚合 patch 子项解析与 SDK 单例重复安装 | existing-test | 无包内行为代码；由 scripts/aggregate.mjs --check 与 scripts/family-host-dependencies.test.mjs 门禁覆盖 |
| f5fbe2330 | 2026-08-15 | fix(ssh): release SFTP channels after each transfer to stop MaxSessions exhaustion (#122) | 每次传输后未释放 SFTP 通道导致 MaxSessions 耗尽 | existing-test | tests/engine.test.ts「ends every SFTP channel exactly once after repeated upload, download, and list calls」「ends the SFTP channel when an upload or list fails」 |
| 093f70722 | 2026-08-14 | fix(task-board,ssh): hide conversation subtree and code header under panels (#100) | 面板下会话子树与代码头部未隐藏 | ui-needs-browser | CSS 隐藏与层级，需浏览器视口验证 |
| 160237593 | 2026-08-14 | fix(task-board,ssh): hide composer under active panel; raise panel z-index (#76 #87) | 激活面板下输入框未隐藏 / z-index 偏低 | ui-needs-browser | CSS 层级与可见性，需浏览器视口验证 |
| 3c784c408 | 2026-08-14 | fix(task-board,ssh): delete data-active attribute instead of assigning undefined | data-active 赋值 undefined 留下字符串属性 | ui-needs-browser | 旧 sidebar-entry DOM 注入路径已由原生 panel 席位取代（当前无该文件）；属旧 DOM 行为，无稳定纯函数面，需旧基线浏览器验证 |
| 41c698a71 | 2026-08-14 | fix(pet,ssh): dock slot, hover panel grace, ssh-config import (#38) | ssh-config 导入缺陷（通配/Match/大小写/注释） | existing-test | tests/ssh-config.test.ts（Include glob 词法序、Match 隔离、大小写与末次覆盖、缺失文件）；tests/store.test.ts（导入跳过原因） |
| 114b75280 | 2026-08-14 | fix: 修复评审缺陷——skin-center pnpm 布局、面板自愈盲区、junction 删除、聚合与构建脚本加固 | 面板自愈盲区等评审缺陷（旧 sidebar-entry） | ui-needs-browser | 旧 sidebar-entry DOM 注入路径已被原生 panel 席位取代；DOM 自愈/布局需浏览器验证，无稳定纯函数面 |
| c0a98c715 | 2026-08-14 | fix(task-board,ssh): make center panels mutually exclusive and jump out on sidebar clicks | 中栏面板互斥与侧栏点击跳出 | ui-needs-browser | 旧 mount.tsx/sidebar-entry DOM 交互已由原生 panel 席位取代；需浏览器验证 |
| 17f183943 | 2026-08-14 | fix(task-board, ssh): locate the sidebar root and new-session row on current shells | 侧栏根与新会话行定位适配当前 shell | ui-needs-browser | 依赖宿主 DOM 选择器，已由原生 panel 席位取代；需浏览器真实 shell 验证 |
| 666b16327 | 2026-08-14 | fix: 插件发布 files 通配包含代码分割 chunk，补齐 repository 字段 | 发布 files 通配缺代码分割 chunk / repository 字段 | existing-test | 打包清单修复；由 pnpm build 与 scripts/lib-artifact-check.mjs 发布清单门禁覆盖 |
| 451c54e86 | 2026-08-13 | fix: ssh_list 工具返回值含 undefined 字段导致 not lossless JSON（可选字段条件展开） | ssh_list 返回值含 undefined 属性破坏 lossless JSON | existing-test | tests/tools.test.ts「returns hosts and renders a table」；tests/service.test.ts 字段投影与「operator's sibling plugin never receives credentials or the ProxyCommand text」 |

## 新增属性测试文件与用例索引

`packages/dsh-ssh/tests/bugfix-pbt-host-and-trust.spec.ts`（8 用例）：

- A1 operator submitting an out-of-range port or a control character in host or user is refused（seed 0x5b101, 300 runs）
- A2 operator combining both proxy transports is refused while a single transport is accepted（0x5b102, 250）
- A3 operator normalizing ProxyCommand, agent path and forwarding values observes trimmed idempotent rules（0x5b103, 300）
- A4 operator expanding a ProxyCommand substitutes every supported token once without re-expanding values（0x5b104, 300）
- A5 operator expanding unknown tokens or a token-bearing host keeps them verbatim instead of recursing（0x5b105, 250）
- A6 operator resolving DSH_HOME gets an absolute path that honors explicit overrides and trims blanks（0x5b106, 300）
- A7 operator encrypting arbitrary Unicode secrets round-trips them and rejects context swaps or tampering（0x5b107, 120）
- A8 operator checking arbitrary values sees only versioned aes-256-gcm string envelopes accepted（0x5b108, 250）

`packages/dsh-ssh/tests/bugfix-pbt-loopback-and-socket.spec.ts`（4 用例）：

- B1 operator behind any forwarding header is refused the loopback route even on a loopback socket（0x5b201, 120）
- B2 operator with arbitrary socket, Host, proxy, origin and cross-site markers gets the exact loopback verdict（0x5b202, 500）
- B3 operator whose connection service is missing, throwing, rejecting or peerless is denied admission（0x5b203, 300）
- B4 operator opening a terminal or projects stream resolves same-origin on web pages and only a valid shell Host on app pages（0x5b204, 400）

`packages/dsh-ssh/tests/bugfix-pbt-sidebar-order.spec.ts`（2 用例）：

- C1 operator comparing any two session facts gets a total order led by blanks, then pinned unarchived, then recency and id（0x5b301, 400）
- C2 operator sorting a mixed local and remote session list keeps the order transitive and independent of input order（0x5b302, 250）

`packages/dsh-ssh/tests/bugfix-pbt-mount-once.spec.ts`（3 用例，确定性，无 PRNG seed）：

- M1 operator mounting the same package twice while the holder lives sees one run and a replay after release
- M2 operator disposing a waiting mount before the holder releases sees no replay into the dead context
- M3 operator whose mount body throws has the name released so the next mount still runs

`packages/dsh-ssh/tests/bugfix-pbt-telemetry.spec.ts`（2 用例，jsdom + 内存 Storage 与 navigator fake）：

- T1 user on an automated browser is not counted because no visitor id or daily marker is minted（0x5b501, 60）
- T2 user on a normal browser still mints a visitor id and keeps the daily marker until the send is accepted（确定性）

`packages/dsh-ssh/tests/bugfix-pbt-recent-fixes.spec.ts`（13 用例）：

- R1 operator resolving orphaned turn liveness across host bridge states gets exact running flags on summaries and pages（确定性集成状态机）
- R2 operator running a local fallback turn on a bridge-dead device keeps running until cancel then settles idle（确定性集成状态机）
- R3 operator watching an unchanged open log turn receives an empty running=false delta when the host bridge dies（确定性 watch 轮询）
- R4 operator streaming silent host bridge turns receives heartbeats only while unfinished and never after done（真实 Unix socket + 事件释放，无 sleep）
- R5 operator parsing launcher heartbeat lines ignores them without disturbing session or final events（seed 0x5b601, 200 runs）
- R6 operator building sdk-preset turn commands and stdin gets sdk-preset launcher and lossless config and images（seed 0x5b602, 250 runs）
- R7 operator evaluating sdk-preset version ranges matches comparator semantics on supported comparators（seed 0x5b603, 300 runs）
- R8 operator experiencing send failures keeps composer errors across background snapshots until dismissed or retried（controller 公开快照状态机）
- R9 operator keeping sidebar spinner in sync with live turns sees running mirror across start, lagging sync, failure and completion（controller 公开快照状态机）
- R10 operator computing sidebar menu frames gets bounded integer geometry across arbitrary viewports and sidebars（seed 0x5b604, 400 runs）
- R11 operator parsing jump specs, launcher status and host aliases rejects whitespace, non-integers and option-like aliases（seed 0x5b605, 400 runs；seed 0x5b606, 300 runs）
- R12 operator streaming stderr over the byte cap gets truncated=true and bounded stderr bytes（40 组固定种子序列 0x5b607 起）
- R13 operator reading a store with malformed inner fields gets empty lists and an intact corrupt backup（确定性枚举）

`packages/dsh-task-board-ssh/tests/bugfix-pbt-ledger-and-payload.spec.ts`（6 用例）：

- D1 operator storing arbitrary history and Unicode text gets a strictly under-ceiling payload with intact characters（0x5c101, 200）
- D2 operator reading arbitrary unknown payload values gets a diagnostic or an idempotently parsable payload（0x5c102, 400）
- D3 operator reading a payload with one bad history entry or an unknown pending member keeps the rest（0x5c103, 200）
- D4 operator settling a run removes the active slot, dedupes history by run id and keeps the bounded newest window（0x5c104, 250）
- D5 operator reading live state and the latest session observes only non-terminal active runs and non-empty sessions（0x5c105, 250）
- D6 operator writing a host payload keeps cleared members explicit and survives a JSON round-trip under the ceiling（0x5c106, 250）

`packages/dsh-task-board-ssh/tests/bugfix-pbt-logs.spec.ts`（6 用例）：

- E1 operator cutting arbitrary Unicode log text to a byte budget never splits a character and always keeps a prefix（0x5c201, 350）
- E2 operator slicing arbitrary log text from a byte offset drops at most the offset and never cuts a character（0x5c202, 350）
- E3 operator polling arbitrary log chunks with duplicates sees every byte delivered once across windows and truncation（0x5c203, 200）
- E4 user appending arbitrary chunk frames sees exact lines, ignores duplicate frames and clears on a new run（0x5c204, 250）
- E5 user receiving overlapping frames sees each byte kept once without losing earlier lines（0x5c205, 200）
- E6 user scrolling an arbitrary log sees a bounded mounted window that still reaches the last row（0x5c206, 400）

`packages/dsh-task-board-ssh/tests/bugfix-pbt-queue-and-workspace.spec.ts`（7 用例）：

- F1 operator queuing arbitrary entries gets FIFO by request instant with the run id as a stable tie-break（0x5c301, 300）
- F2 operator freeing one host slot on any queue hands it to the card that waited first（0x5c302, 250）
- F3 operator storing any per-host cap value observes a clamped integer between one and sixteen（0x5c303, 300）
- F4 operator naming arbitrary state directories and run ids gets only normalized absolute paths and ref-safe ids（0x5c304, 350）
- F5 operator laying out a git workspace gets deterministic hashed cache names and consistent branch refs（0x5c305, 250）
- F6 operator supplying an arbitrary repository address sees fetch and push place it only after the option terminator（0x5c306, 300）
- F7 operator handing a URL with embedded credentials to an error path gets the credentials redacted（0x5c307, 200）

`packages/dsh-task-board-ssh/tests/bugfix-pbt-input-and-launcher.spec.ts`（9 用例）：

- G1 operator sending arbitrary JSON values to the action parser gets a structured verdict and never an exception（0x5c401, 400）
- G2 operator mutating a valid action envelope sees only the untouched envelope accepted（0x5c402, 400）
- G3 operator validating arbitrary templates sees a refusal exactly when a placeholder, length or prompt reference is invalid（0x5c403, 350）
- G4 operator reading arbitrary agent output text gets exactly the JSON object lines and skips progress text（0x5c404, 350）
- G5 operator resolving the remote state directory strips trailing home slashes before appending the suffix（0x5c409, 150）
- G6 operator reading arbitrary launcher status text gets a known state or unknown with integral fields（0x5c405, 300）
- G7 operator installing a launcher through staging replaces the target atomically and never writes through it（0x5c406, 250）
- G8 operator naming arbitrary run ids gets path-safe directories and quoted launcher commands only for valid ids（0x5c407, 300）
- G9 operator passing an impossible tail offset or byte limit sees the launcher builder refuse before any command exists（0x5c408, 80）

`packages/dsh-task-board-ssh/tests/bugfix-pbt-target-and-settings.spec.ts`（6 用例）：

- H1 operator parsing arbitrary JSON values gets a structured verdict, never an exception and an idempotent accepted value（0x5c501, 400）
- H2 operator pinning an arbitrary repository URL or base ref gets it accepted exactly when it cannot become a git option（0x5c502, 400）
- H3 operator adding an unknown member to any target or run record nesting sees it refused rather than dropped（0x5c503, 350）
- H4 operator asking whether any run phase is terminal gets the four settled phases only（0x5c504, 120）
- H5 operator editing one agent row preserves other rows, resume templates and ordering then clears cleanly（0x5c505, 350）
- H6 operator reading arbitrary settings values sees malformed rows dropped and never an exception（0x5c506, 350）

合计：11 个新测试文件，66 个新用例（其中 `packages/dsh-ssh/tests/` 下 6 个文件 32 个用例）；全部使用固定 seed（或确定输入），无 `vi.mock` / `vi.spyOn` / `sinon` / 任意 sleep。

## 可属性化 bug 类到新增属性测试的映射

| bug 类 | 新增属性测试 |
| --- | --- |
| host/user 控制字符、端口越界、ProxyCommand 与 ProxyJump 互斥、别名/转发开关归一化 | A1、A2、A3 |
| ProxyCommand token 展开：已知 token 单次替换、未知 token 原样、值不二次展开 | A4、A5 |
| DSH_HOME 路径解析：空白回退、绝对/相对/波浪号、恒为绝对路径 | A6 |
| 凭据信封：AES-256-GCM 往返、上下文绑定、篡改拒绝、信封形状守卫 | A7、A8 |
| loopback 围栏：转发头一律拒绝、Host/来源/跨站判定、connection 服务 fail-closed | B1、B2、B3 |
| 终端/项目流 socket URL：同源 web 页面、桌面页面仅用合法 http(s) 无 userinfo 的 streamBaseUrl | B4 |
| 平铺侧栏排序：空会话、置顶未归档、更新时间与 id 决胜、全序与置换不变 | C1、C2 |
| 同包重复挂载：持有者释放后的重放、死等待者不重放、mount 异常释放名字 | M1、M2、M3 |
| 自动化浏览器心跳守卫：webdriver 下不落 visitor/day；正常浏览器仍建 visitor 且失败不标记当日 | T1、T2 |
| 孤儿远程回合结算：宿主桥不可用、本地回退在途与取消、unchanged watch delta | R1、R2、R3 |
| 回合流心跳：宿主桥心跳仅在未完成时发送、结束即停、错误帧无心跳；心跳行解析忽略 | R4、R5 |
| sdk-preset 回退与错误保留：命令/stdin 构造、图片 base64 往返、版本比较器、错误跨快照保留与清除 | R6、R7、R8 |
| 侧栏转圈与实时回合同步：开始/滞后同步/失败/完成/断流镜像 running | R9 |
| 侧栏菜单几何边界：整数坐标、正宽度、视口右界不越界 | R10 |
| store/stream/jump/启动器/别名不变量：内部形状隔离、stderr 截断标记、jump 空白、安全整数、别名首字符 | R11、R12、R13 |
| 账本载荷：严格低于 64 KiB、历史裁剪、Unicode 不拆代理对、解析幂等、坏条目跳过、未知 pending 成员丢弃 | D1、D2、D3 |
| 运行账本状态：settled 去重并移出 active、active 不改历史、终态不 live、latest session 取最后非空、写回清理键 | D4、D5、D6 |
| 日志字节边界：UTF-8 预算裁剪、按字节切片、窗口增量交付去重与截断重读、客户端重叠帧去重、可见窗口算术 | E1、E2、E3、E4、E5、E6 |
| 每主机队列：FIFO 与 runId 决胜、start/waiting 精确划分、释放槽位优先给等待者、cap 归一化 | F1、F2、F3 |
| git 工作区边界：远端目录归一化、runId ref 安全、缓存名哈希与布局、fetch/push 地址位于 -- 之后、URL 凭据脱敏 | F4、F5、F6、F7 |
| 动作信封与启动器协议：结构化校验、未知字段拒绝、自定义模板占位符、NDJSON 只取对象行、状态行解析、启动器原子安装、runId 与偏移校验 | G1、G2、G3、G4、G5、G6、G7、G8、G9 |
| 目标与设置校验：target/run 幂等解析、git URL/base 选项注入、未知成员拒绝、终态阶段、覆盖行保留 resumeCommand 与排序、任意设置值容错 | H1、H2、H3、H4、H5、H6 |

## 仍无法属性化的项及理由

- CSS/布局/视觉类（ui-needs-browser）：侧栏入口尺寸与间距、面板隐藏与 z-index、窄屏触控目标、终端容器 refit、Hero 设备/工作区弹层与菜单布局、右侧栏滚动、聊天 chrome 镜像等。jsdom 不计算布局，属性测试无法观测计算样式与像素结果；替代验证为既有 jsdom 交互用例与真实浏览器（ui-screenshot-verify）截图比对。
- 旧 sidebar-entry/mount DOM 注入路径（3c784c408、114b75280、c0a98c715、17f183943）：相关文件已被原生 panel 席位重构移除，当前无稳定纯函数面，只能在实际宿主 DOM 中验证。
- Lead 在途文件（by-lead，7e5762609、966788231）：修复主体位于 Lead 正在改的 manager.ts / remote-scripts.ts / session-parser.ts，测试若依赖其内部协议会与 Lead 改动冲突；由 Lead 覆盖，公开路由副作用由既有 routes/UI 测试兜底。
- 进程/网络/时钟生命周期类（现有测试覆盖）：SFTP 通道释放、连接池在途竞态、ProxyCommand EPIPE、隧道死链、sshd 夹具、设置表面重建、异步卸载竞态等，依赖真实 socket、子进程或微任务时序；已有确定性现有测试，未强行改写为属性测试。
- 平台相关项（e0fa9dea6）：win32 的 `relative()` 分隔符转换在 POSIX 本机不可复现，由 Windows CI 与现有 walkLocalDir 测试覆盖。
- 纯清单/门禁类（依赖钉扎、files 通配、engines 下限、Dependabot）：无运行时行为可断言，由 scripts 门禁（family-dsh-engines、family-host-dependencies、aggregate --check、libs-check）覆盖。

## 2026-12-21 审计校准与新增修复登记

### 1. 提交分母校准（按拓扑区间与非 merge `^fix`，不用 `%ct` 过滤）

原表头计数命令没加 `--no-merges`，且范围写 `--since=2025-08-01` 再加日期过滤。审计提醒：`c0d7e2546` / `6e6784ac6` / `7f3db3156` 作者提交时间早于矩阵刷新提交 `2efd14503`，但经合并提交在 `2efd` 之后才进 `dev`，按作者时间过滤会漏。按拓扑区间与 `--no-merges` 实测：

- `git log --no-merges --format=... 2efd14503 -- packages/dsh-ssh packages/dsh-task-board-ssh | grep -cE fix` 非 merge `^fix` 计数 = **118**（与矩阵原 118 行一致）。
- `2efd14503..HEAD` 同范围同口径新增非 merge `^fix` = **12** 笔；截至本轮全部代码提交（不含后续纯文档提交）两包非 merge `^fix` 合计 **130** 笔。
- 审计更宽口径提到的 `A∪B` 124 与并集 `U` 125 是把触及 `dsh-ssh`/`dsh-task-board-ssh` 或共享镜像文件的其它包 `fix` 纳入所致（例如 `1a1bb6aa9`、`6b62b1bab` 触及 `dsh-agents`，不落在矩阵 `git log -- <两包路径>` 分母里），此处按矩阵路径分母单列，另把本轮两个 `dsh-agents` 侧相关修复注明：`6b62b1bab`（`gateHarnessDraft` 保留 `__proto__` env 键，由 `packages/dsh-agents/tests/pbt-agents-guards-wave.spec.ts` 第 7 条钉住）。

### 2. 审计指出的矩阵 SUT 错配与标签修正

| 提交 | 审计发现的原矩阵问题 | 校准后的 SUT 与当前证据 |
| --- | --- | --- |
| `7f4b5f0a3` | 原表引用 D2/D3（`parseSshLedgerPayload`）、E1/E2（`takeWithinBudget`/`sliceFromByte`）、G3/G4（未改动的 `custom.ts`/`types.ts`），均不是本提交改动的函数 | 实际改动是 `trimSshLedgerPayload`、`SshLogWindows` 类方法与 `withAgentCommand`。现由 `pbt-host-and-adapters-wave.spec.ts` 直接测 `SshLogWindows.push/adopt/take/replay/cursor`（4 条模型属性）与四个真实 adapter 命令构造（`dsh`/`claude`/`codex`/`custom` 的 sh 回读）以及 `trimSshLedgerPayload` 400-run 差分 PBT 覆盖 |
| `a5b235c75` | 引用 F1-F3 测 `queue.ts`，但该提交未改 `queue.ts` | 队列属性只作 `queue.ts` 自身不变量记录，不再冒充 `a5b235c75` 改动覆盖；`admitRuns`/`normalizePerHostCap` 现由 `pbt-host-and-adapters-wave.spec.ts` 的队列参考模型属性直接覆盖 |
| `ba415ebd2` | 引用 C1/C2 comparator，函数体未变 | 标签按 `existing-test` 理解，不计为新增 PBT |
| `b4ad7d413` | 原 B3 `requestRejection` 分支生成次数为 0（假分支覆盖） | 不把该 0 命中属性算覆盖；新波次用 `arb` 加权生成器显式混入拒绝分支样本并加 2 个负向变异断言保证分支必触发 |
| `13fa8ed2c` / `da0967fc8` / `7f4b5f0a3` | 标 `new-pbt` 但只有部分子根有 PBT | 改为「部分子根 PBT」口径：`13fa8ed2c` 整数词法现由 `pbt-core-pure-wave.spec.ts` 3 条 K15 属性 + `invariants-core.spec.ts` 参考模型强化覆盖；`da0967fc8` 未覆盖子根仍需按各自 SUT 定向属性补 |
| `3a46f6f17` / `b0a8dc35d` / `f5f873f9a` / `4ff39da50` | 原标 `existing-test`，实际已有部分子根 PBT 被漏标 | `b0a8dc35d` 终端背压滞回现由 K10（`pbt-stream-terminal-sftp-wave.spec.ts`）完整模型覆盖；其余三笔仅部分子根有 PBT，不夸大为全提交覆盖 |
| `a7ac777ba` / `c7bca41bc` | 漏标已有 PBT | `computeSidebarMenuFrame` 已有 PBT（`bugfix-pbt-recent-fixes.spec.ts`）且新增 CDP 几何场景 2（48 runs 视口收束实测全过）；`c7bca41bc` 部分重试逻辑有属性覆盖 |
| `7e5762609` / `966788231` | 原 `by-lead` 2 行缺 PBT | `7e5762609` 的预设日志折叠与分页已由 K07 两条属性（`pbt-menu-and-lifecycle-wave.spec.ts`）覆盖；`966788231` 的图片嗅探/`DATA:` 大小写/`partIndex`/`dshHome` 回退已由 K16 三条属性（`pbt-mount-image-mirror-wave.spec.ts`）覆盖 |

旧文件里的假 PBT / 弱预言机（审计 1.4 点名 5 处）已在提交 `5a261c566` 修掉：`utf8-stream-pbt.spec.ts` 改为真实驱动 `TerminalSessionRegistry`（不再只测标准库 `StringDecoder`）、`cross-platform-and-git-pbt.spec.ts` 改为测 `parseLauncherStatus` 换行解析（不再测本地 `normalizeLf`）、R5 改为 session/heartbeat/坏行混合且断言全部行互异并精确 `toEqual` 预言机（不再 `distinctLineValues=1`）、R11 加独立 `parseJumpSpec` 参考解析器精确比对（杀 `() => undefined` 变异体）、`invariants-core.spec.ts` 增加 `parseLauncherStatus` 独立参考对象全等断言。

### 3. `2efd14503..HEAD` 矩阵范围内全部 12 笔非 merge `^fix` 提交与 PBT 映射

| 提交 | 日期 | 主题 | 当前属性/回归测试证据 |
| --- | --- | --- | --- |
| `7f3db3156` | 2026-12-19 | fix(dsh-ssh): decouple remote turn lifetime from transport and plugin lifecycle | `packages/dsh-ssh/tests/pbt-menu-and-lifecycle-wave.spec.ts`（K06 断连/插件生命周期不取消远端回合）+ `transport-lifecycle-pbt.spec.ts` |
| `6e6784ac6` | 2026-12-19 | fix(dsh-ssh): harden status ownership, cancel confirmation, and error preservation | `packages/dsh-ssh/tests/pbt-menu-and-lifecycle-wave.spec.ts`（K03 取消帧 alias/sessionId、K04 错误精确匹配清除）+ `transport-lifecycle-pbt.spec.ts` |
| `c0d7e2546` | 2026-12-19 | fix(dsh-ssh): close early cancel window with cancel marker handshake | `packages/dsh-ssh/tests/detached-cancel-marker-pbt.spec.ts` + `remote-scripts-hardening-pbt.spec.ts`（K19 早取消 marker，含本轮 C-08 sessionId 残留反例修复） |
| `599e65fe9` | 2026-12-19 | fix(dsh-ssh): project remote subagent messages as trigger rows | `packages/dsh-ssh/tests/session-parser-context-pbt.spec.ts`（K02 trigger 投影/回退）+ B1 单源 parser（`remote-scripts.ts` 直接调 `__SP.parseSessionJsonl` 消除 Host/远端差分漂移） |
| `e8fbf7637` | 2026-12-20 | fix(agents): harden native mirror sessions from model selector | 按审计 1.4 核对为测试注释小改，不作为独立行为缺陷根；相关镜像逻辑由镜像不变量测试覆盖 |
| `bd8d95738` | 2026-12-20 | fix(dsh-ssh): increment menu fork titles and converge incrementally | `packages/dsh-ssh/tests/pbt-menu-and-lifecycle-wave.spec.ts`（K01 `forkRemoteSession` BigInt 标题递增、`mirrorChild` 边界与 `force:false` 收敛） |
| `942c1c968` | 2026-12-21 | fix(task-board-ssh): verify runner process identity and bound ledger text by code points | `packages/dsh-task-board-ssh/tests/launcher-process-pbt.spec.ts`（runner `pid.start` 身份核对、无 setsid 不杀负 pgid、带启动校验后序杀孙辈、代码点 `boundText`） |
| `7b52a2220` | 2026-12-21 | fix(dsh-ssh): conserve openChannel pool slots, bound worker pending queue and harden input guards | `packages/dsh-ssh/tests/channel-pool-guards-pbt.spec.ts`（`settleInner` 槽位守恒、worker 64 pending 复核、`parseJumpSpec` 词法、私钥 `^` 锚、host 拒前导 `-`、`on*` disposer） |
| `deeda8ae0` | 2026-12-21 | fix(dsh-ssh): harden session mirror seq decoding and canonical context projection | `packages/dsh-ssh/tests/mirror-official-invariants-pbt.spec.ts`（官方 Session 真类：区间解码、ignorable 一致、`mapSurfaceOptions`、原子 append、`localId` 防碰撞）+ `session-parser-context-pbt.spec.ts` |
| `8e5fc5946` | 2026-12-21 | fix(dsh-ssh): harden index cache stamps, semver ranges and detached cancel markers | `packages/dsh-ssh/tests/remote-scripts-hardening-pbt.spec.ts`（`.stamp` 精确戳/`find -H`、UTF-8 字节上限、`satisfiesDshVersionRange` semver 差分、detached 身份）+ `detached-cancel-marker-pbt.spec.ts` |
| `83c94e4be` | 2026-12-21 | fix(dsh-ssh): include inode in HostStore cache file identity | `packages/dsh-ssh/tests/pbt-store-and-summarize-wave.spec.ts`（K20 `HostStore` 缓存 inode 身份：等尺寸同 mtime rename 确定性反例 + 随机序列） |
| `963527a0d` | 2026-12-21 | fix(dsh-ssh): unify terminal close probes and reject stale close failures | `packages/dsh-ssh/tests/terminal-close-invariants-pbt.spec.ts`（C-18/19/20 真实组件轨迹与 PRNG 模型） |

此外，`dsh-agents` 侧本轮 PBT 波次新增 `packages/dsh-agents/tests/pbt-agents-guards-wave.spec.ts`（14 条属性）覆盖了 `harnessShellWriteFile` 引号转义、`HarnessAdapterRegistry` 注册/重放/撤销模型、`NdjsonLineReader` 跨 chunk/CRLF/超限恢复、`gateHarnessDraft`/`isValidHarnessSettings` 边界（含本轮新抓出的 `__proto__` 丢键反例）、模型 pin/目录与 ACP 配置递归解析等逻辑根。
