# dsh-ssh / dsh-task-board-ssh 删减候选审计

审计范围：`packages/dsh-ssh/**`、`packages/dsh-task-board-ssh/**`（仅 `git ls-files` 已跟踪文件）。

快照说明：任务给定基线为 `7e5762609` 的 66,883 行（src 42,146；tests 23,869；其余 868）。审计期间 Lead 已推进到 `2af2546b6` 并有未提交源码改动，实测当前工作树约 67,749 行；下文行号按本次审计快照记录，`remote-scripts.ts`、`manager.ts`、`engine.ts`、`stream-exec.ts` 的行号会随并行改动漂移，复核时以括号内的符号名定位。

## 结论

- 50% 目标为不超过 33,442 行，即需要在 66,883 行基线上删掉 33,441 行。
- 在不删用户可见行为、不降低安全边界、不降低测试保障的前提下，**推荐可执行缩减约 876 行**（约 1.3%）；即使把高风险 CSS 去重与可选重复测试删除全部算上，**现实上限约 1,476 行**（约 2.2%）。
- 按推荐执行后约 66,007 行，距离 33,442 行仍差 **32,565 行**；按上限执行后约 65,407 行，仍差 **31,965 行**。
- **50% 不可达**。算术下界：即使把 23,869 行测试和 868 行文档/配置全部删除（两者都不允许），src 仍有 42,146 行，仍需再删除 8,704 行源码（约 20.7% 的 src）才能到 33,442 行。因此任何达到 50% 的方案都必然删除功能、用户可见行为或安全/测试保障。

## 分类统计

| 分类 | 推荐保守可缩减 | 可选上限 | 说明 |
| --- | ---: | ---: | --- |
| dead-code | 86 | 86 | 未引用 locale 44、controller 死状态 26、未引用导出类型 12、测试死字段 4 |
| duplication | 466 | 466 | embedded script 公共前缀 100、controller 50、DeviceSelector 50、popover 60、routes 30、api 25、parser 20、manager 20 等 |
| stale-tests | 285 | 412 | 测试 setup 合并 285（不删断言）；可选重复/source-mirror 测试 77；可选表驱动重构 50 |
| styles | 39 | 512 | 未使用 CSS 类 39；重复声明块合并上限 473（高风险，需视觉回归） |
| **合计** | **876** | **1,476** | 可选上限包含高风险 CSS 合并与可选测试删除 |

口径：dead-code 为删除未引用声明/写入；duplication 为提取共享 helper 后的净减少；stale-tests 的推荐项只合并重复 setup、保留全部断言；styles 的重复声明合并按“删除重复块并并入已有 selector”估算上限。

## Top 20 高收益候选

验证列使用下方“验证命令图例”的编号。风险高且标注“可选”的条目不应作为第一阶段改动。

| # | 候选与锚点 | 分类 | 估计行数 | 风险 | 验证 |
| ---: | --- | --- | ---: | --- | --- |
| 1 | `src/client/remote-projects/remote-projects.module.css:393-413,838-853,1091-1101,2128-2132` 等 27 组相同声明块合并（54 个重复块、331 行重复规则，脚本估算净省 277，可选上限） | styles | 277 | 高 | V-ui |
| 2 | `tests/remote-projects-ui.spec.tsx:1163,1318,1452,1508,1745,1791,1861,2059,2129,2179,2260,2424` 12 处重复 `RemoteSessionView` 挂载 setup 提取 helper | stale-tests | 150 | 低 | V-ssh |
| 3 | `src/client/panel/panel.module.css` 16 组相同声明块合并（22 个重复块、134 行重复规则，估算 112，可选上限） | styles | 112 | 高 | V-ui |
| 4 | `src/remote-projects/remote-scripts.ts:198,208,1038,1048,1248,1258,1265,2317,2327,2413,2423,2430,2502,2512,2519,2623,2627,3240` `emit` 8 份、`expandHome` 8 份、`isInside` 4 份抽出公共 prelude | duplication | 100 | 中 | V-ssh,V-bench |
| 5 | `src/client/ssh.module.css` 6 组相同声明块合并（12 个重复块、96 行重复规则，估算 84，可选上限） | styles | 84 | 高 | V-ui |
| 6 | `src/client/remote-projects/HeroRemoteControls.tsx:216,273` 与 `RemoteComposer.tsx:948,1061` 的选项行/弹层重复标记抽出共享组件 | duplication | 60 | 中 | V-ssh |
| 7 | `src/client/remote-projects/controller.ts:1269,1384` `sendSteerPrompt` 与 `startPromptTurn` 的 `sendFrame`、图片上传、target 校验重复（约 1291-1345 与 1405-1487） | duplication | 50 | 中 | V-ssh |
| 8 | `src/client/remote-projects/DeviceSelector.tsx:128,333` 两个设备菜单组件重复的菜单项/勾选/关闭逻辑（129-139 与 334-344、198-207 与 377-386、251-267 与 412-429） | duplication | 50 | 中 | V-ssh |
| 9 | 其余测试重复 setup：`tests/host-agent-surface.spec.ts:11`、`host-run.spec.ts:11`、`host-workspace.spec.ts:19`、`connection-pool.test.ts:451,481`、`tests/support/fake-ssh.ts:211,288`、`routes.test.ts:615,660` | stale-tests | 50 | 低 | V-ssh,V-tb |
| 10 | `src/client/locales.ts` 22 个未引用键（zh 5,51,144,155,157,158,187,203,206,217,239,244,247,309,338,340-342,347,352,409,414；en 464,510,603,614,616,617,646,662,665,676,698,703,706,768,797,799-801,806,811,868,873） | dead-code | 44 | 低 | V-ssh,V-i18n |
| 11 | 未使用 CSS 类：`remote-projects.module.css:611-616,895-902,2069-2071,2577-2581` 与 `panel.module.css:404-422` | styles | 39 | 低 | V-ui |
| 12 | `src/remote-projects/remote-scripts.ts:1270,1302,2655,2664` session/image 两段脚本的 session 定位、zstd 解压与路径包含判断共用 helper | duplication | 35 | 中 | V-ssh,V-bench |
| 13 | `src/remote-projects/routes.ts:243-255,332-344,405-417` 三处 GET `alias+cwd` 参数校验与响应重复，抽出 guard/参数 helper | duplication | 30 | 低 | V-ssh |
| 14 | `tests/remote-projects-manager.spec.ts:174,468,567,961,1006,1056` 重复 manager/fake SSH 初始化 setup 提取 helper | stale-tests | 30 | 低 | V-ssh |
| 15 | `tests/remote-projects-routes.spec.ts:393,500,555` 三处 WebSocket 连接/收帧/等待 setup 提取 helper | stale-tests | 30 | 低 | V-ssh |
| 16 | `src/client/remote-projects/controller.ts:207-209,307-310,388-390,409-412,515,614,649,662-682` 删除无读取的 `expandedDevices`、`initializedExpansion`、`showArchived` 与两个 toggle 方法 | dead-code | 26 | 低 | V-ssh |
| 17 | `tests/session-meta-ui.spec.tsx:273,436,472,586,624` 复用 `buildOfficialSidebarDom` 并合并挂载 setup | stale-tests | 25 | 低 | V-ssh |
| 18 | `src/client/api.ts:623-731` `closeTerminalSession` 与 `terminalSocket` 重复的帧解析/socket 建立逻辑提取 helper | duplication | 25 | 中 | V-ssh |
| 19 | `src/remote-projects/session-parser.ts:1026-1110` `sliceSessionPage` 两个返回分支 26 行相同字段组装提取 page builder | duplication | 20 | 低 | V-ssh |
| 20 | `src/remote-projects/manager.ts:2066,2095` `cancelRemoteSession` 与 `forkRemoteSideSession` 重复的 host-turn 命令/解析 setup | duplication | 20 | 中 | V-ssh |

## 证据与复核

### dead-code

- **未引用 locale 键 44 行**：用脚本比较 `locales.ts` 的 key 集合与 `src`、`tests`、`README*` 中的所有字面量引用，得到 22 个只在词典定义出现的键（zh/en 各一行）；`rg -n 'entry.tooltip|hosts.notConnected|transfer.remotePath|...' packages/dsh-ssh/src packages/dsh-ssh/tests` 在 `locales.ts` 之外无命中。动态键 `projects.session.cat.*`、`projects.session.tool.*` 等不在候选内。
- **controller 死状态 26 行**：`rg -n 'expandedDevices|initializedExpansion|showArchived|toggleDeviceExpanded|toggleShowArchived' packages/dsh-ssh/src packages/dsh-ssh/tests` 显示只有 `controller.ts` 的写入、快照字段和两个方法定义，UI 与测试均无读取；`loadingDevices`、`expandedProjects` 的私有状态仍被内部逻辑使用，只删除其在 `RemoteProjectsSnapshot` 中无外部读取的字段（`controller.ts:204,207-209`）。因此删除 `expandedDevices`、`initializedExpansion`、`showArchived` 及其写入不会改变行为。
- **未引用导出类型 12 行**：对全部 src 的导出声明按全仓 tracked TS/TSX 出现次数统计，以下声明除定义外无引用：`protocol.ts:234-236` `ApiErrorBody`（3）、`protocol.ts:498-503` `RemoteSessionMetaRequest`（6）、`task-board/src/host/tools.ts:17` `SshToolName`（1）、`workspace-seam.ts:19` `CreateSshWorkspaceStrategies`（1）、`workspace-seam.ts:21` `NO_WORKSPACE_STRATEGIES`（1）。
- **测试死字段 4 行**：`tests/helpers/ssh-server.ts:89` 的 `harnessState` 私有字段只赋值不读取（`tsc --noUnusedLocals` 报 TS6133）；`tests/service.test.ts:172` 的 `surfaces` 形参未被读取。清理赋值/字段即可。
- **已排除的死代码误报**：`SshApiError`、`SshPanelIcon` 等导出虽无外部引用，但在同文件使用，删除 export 关键字不减少行数，不作为行数候选。

### duplication

- 归一化扫描规则：对全部 tracked TS/TSX 按行 trim 后比较 8 行窗口，过滤空行、注释、纯闭合行，取最长连续相同区域。结果包含 102 个长度不小于 8 行的重复区域。
- `remote-scripts.ts`：`emit` 在 `198,1038,1248,2317,2413,2502,2623,3240` 共 8 份（其中 image 脚本是只写 raw 的 3 行变体），`expandHome` 在 `208,1048,1258,2327,2423,2512,2627` 共 7 份加 launcher `3038` 一份，`isInside` 在 `1265,2430,2519,2650` 共 4 份；抽出公共 prelude 后净省约 100 行。`rg -n '^function (emit|expandHome|isInside)\(' packages/dsh-ssh/src/remote-projects/remote-scripts.ts` 可复核。
- `controller.ts`：`sendSteerPrompt`（1269 起）与 `startPromptTurn`（1384 起）中 `const sendFrame`、`Promise.all(images.map(upload...))`、target 判定和 requestId 初始化相同，扫描得到 15 行和 8 行的重复窗口；合并 helper 净省约 50 行。
- `DeviceSelector.tsx`：`SidebarDeviceAction`（128 起）与 `HeroDeviceOption`（333 起）重复 `useSyncExternalStore`/`useDismissMenu`/`checkSlot`/设备行 JSX；重复窗口为 11、9、8、8 行，净省约 50 行。
- `HeroRemoteControls.tsx` 与 `RemoteComposer.tsx`：模型/权限/effort 菜单的选项行与弹层重复窗口为 15、12、9、8、8 行，净省约 60 行。
- `routes.ts`：`alias and cwd query parameters are required` 在 249、338、411 三次出现，前置的 guard/URL/参数校验为 10 行重复块，抽 helper 净省约 30 行。
- `api.ts`：`closeTerminalSession`（623）与 `terminalSocket`（674）重复 `onmessage` JSON 解析、socket 构造与错误处理，重复窗口 8 行，净省约 25 行。
- `session-parser.ts:1026-1110` 两个 return 块字段组装相同（约 26 行），抽 page builder 净省约 20 行。
- `manager.ts`：`cancelRemoteSession`（2066）与 `forkRemoteSideSession`（2095）重复 host-turn 命令和 JSON 解码 setup；另 `scheduleWatchPoll` 调用处（1437/1447/1539）可共用调度 helper，合计约 20 行。
- 其余已列候选：`dsh-ssh/src/tools.ts:277-306` tunnel 与 tunnels schema 重复 13 行（约 12）；`TerminalTab.tsx:108` 与 `TransferTab.tsx:74` 重复 host 加载 effect（约 12）；`HostFormDialog.tsx:311` 与 `KeysTab.tsx:138` 重复 modal footer（约 10）；`stream-exec.ts` 8 行、`connection-pool.ts:578,724` 11 行、`sidebar-mount.tsx:159,171` 8 行、`RemoteRightSidebar.tsx:186` 与 `SidebarRemoteProjects.tsx:497` 8 行、`panel/controller.ts:310,322` 8 行，分别约 8-12 行。

### stale-tests

- 扫描全部 tracked 测试标题，真实重复标题只有两处：`engine.test.ts:596` 与 `engine-cluster.test.ts:50`（无 selector 校验）；`client-detail.spec.ts:131` 与 `client-host-contract.spec.ts:111`（日志从首字节回放）。两处都跨测试层，直接删除会丢一层证据，故只列为可选，不进入推荐合计。
- 没有发现 `it.skip`/`describe.skip`/`it.todo`，也没有发现整文件已无行为证据的测试；安全测试（`secret-vault`、`agent-forwarding`、`service`、`routes`、`tunnel-dead-link` 等）不得删减。
- 重复 setup 是测试行数中唯一较大的可压缩部分：`remote-projects-ui.spec.tsx` 有 12 处 `root.render(<RemoteSessionView ... />)`，相邻重复块 13-22 行；`session-meta-ui.spec.tsx` 的内联侧栏 DOM 与 `buildOfficialSidebarDom` 重复 23 行；`remote-projects-manager.spec.ts` 重复 10-12 行 setup 3 组；`remote-projects-routes.spec.ts` 的 WS 连接 setup 重复 19 行；`host-*` 测试的 `scratch`/cleanup 与 `fake-ssh` setup 重复 11-15 行。只抽 helper，不改断言。
- `panel-hosts.test.tsx:119`、`panel-terminal.test.tsx:97,105`、`native-panel-registry.spec.ts:105` 以源码字符串断言清理/挂载实现，行为证据弱但当前承担回归保护；列为 `not-recommended`，除非先补行为测试替代（约 40 行）。

### styles

- 未使用 CSS 类（精确规则行数）：`remote-projects.module.css` 中 `headerControls` 611-616（6）、`compactionBody` 895-897（3）、`disclosureBody` 899-902（4）、`sessionPanelClose` 2069-2071（3）、`diff_add/del/hunk/meta/ctx` 2577-2581（5），合计 21；`panel.module.css` 中 `iconButton` 404-417、419-422，合计 18；`ssh.module.css` 为 0。`rg -n 'headerControls|disclosureBody|compactionBody|sessionPanelClose|diff_add|diff_del|diff_hunk|diff_meta|diff_ctx|iconButton' packages/dsh-ssh/src packages/dsh-ssh/tests` 在 CSS 文件之外无命中。
- 重复声明块：脚本按声明体归一化后统计，`remote-projects.module.css` 27 组、54 个重复块、331 行；`panel.module.css` 16 组、22 个重复块、134 行；`ssh.module.css` 6 组、12 个重复块、96 行。按“保留一个声明体并把 selector 并入”估算净省 277/112/84 行，合计 473。合并会改变规则顺序，部分组与其他覆盖规则存在级联关系，必须逐组拆分并做同视口/主题截图对照，故只作为可选上限。
- 重复 selector 但不是相同声明：`workspaceActions`（393/410）、`imageSpinner`（838/848）、`msgFooter`（1091/2128）、`ssh.module.css` 的 `.input/.select/.followUp`（375/559）。这些不宜直接合并，未计入。

## 其余较小候选（完整清单补充）

| 候选 | 分类 | 估计 | 风险 | 证据 |
| --- | --- | ---: | --- | --- |
| `dsh-ssh/src/tools.ts:277-306` 提取 tunnel/tunnels 共同 schema | duplication | 12 | 低 | 13 行相同对象 schema，`rg -n 'tunnels:' packages/dsh-ssh/src/tools.ts` |
| `TerminalTab.tsx:108` 与 `TransferTab.tsx:74` host 加载 effect helper | duplication | 12 | 低 | 14 行重复窗口 |
| `HostFormDialog.tsx:311` 与 `KeysTab.tsx:138` modal footer helper | duplication | 10 | 低 | 11 行重复块 |
| `stream-exec.ts` zstd/gzip 头处理 helper | duplication | 8 | 低 | 8 行重复区域 |
| `connection-pool.ts:578,724` hop teardown helper | duplication | 10 | 中 | 11 行重复区域 |
| `sidebar-mount.tsx:159,171` 合并重复分支 | duplication | 8 | 低 | 8 行重复块 |
| `RemoteRightSidebar.tsx:186` / `SidebarRemoteProjects.tsx:497` 行摘要 helper | duplication | 8 | 低 | 8 行重复块 |
| `panel/controller.ts:310,322` 提取 tab 状态构造 | duplication | 8 | 低 | 8 行重复块 |
| `protocol.ts:234-236,498-503`、`task-board/.../tools.ts:17`、`workspace-seam.ts:19,21` 删除未引用声明 | dead-code | 12 | 低 | 全仓引用计数为 0 |
| `tests/helpers/ssh-server.ts:89`、`tests/service.test.ts:172` 清理未读字段/形参 | dead-code | 4 | 低 | `tsc --noUnusedLocals` 报 TS6133 |
| `engine.test.ts:596` 与 `engine-cluster.test.ts:50` 重复校验测试（可选删除） | stale-tests | 8 | 中 | 同一断言，unit 版本覆盖 3 个输入；已由 `routes.test.ts` 集成覆盖 |
| `client-detail.spec.ts:131` 与 `client-host-contract.spec.ts:111` 日志回放测试（可选压缩） | stale-tests | 29 | 中 | 重复标题，且 host 侧测试已验证 whole-log replay |
| 表驱动化 `core-adapters.spec.ts`、`core-target.spec.ts`、`client-detail.spec.ts` 中同构用例（可选重构，非删除） | stale-tests | 50 | 中 | 20 个 adapter 用例/276 行、17 个 target 用例/287 行，重复 Given/When/Then 外壳；需保留全部断言 |
| `panel-hosts.test.tsx:119`、`panel-terminal.test.tsx:97,105`、`native-panel-registry.spec.ts:105` 的源码字符串断言（不推荐直接删） | stale-tests | 40 | 中 | `readFileSync(...,'utf8')` + `toContain`，先补行为测试再替换 |

## 不建议的大项（避免为了 50% 破坏行为或保障）

| 大项 | 表面行数 | 不推荐理由 |
| --- | ---: | --- |
| 删除 remote `projectJsonl`（`remote-scripts.ts:1510-1959`，约 450 行，连同 session read 辅助约 600 行），强制走 raw 本地解析 | 450-600 | 会丢失 remote-projected 传输模式、使大于 `maxRawSessionBytes`（6 MB）的会话失败，并改变 `benchmarks/ssh` 的 `session.remote-read` 性能与现有 transport 测试；属于行为/性能变更 |
| 删除 `dsh-task-board-ssh/src/core/contract.ts` 的契约重述（33 个导出接口/类型） | 377 | 包边界要求消费方同形重述，直接 import 本包 `src/**` 违反 AGENTS.md；不是可删重复代码 |
| 删除整批测试或所有非核心测试 | 23,869 | 直接降低安全、并发、SSH 转发、存储迁移与 UI 行为证据；即使全删也到不了 50% |
| CSS 压缩成单行或删除换行/注释 | 约 2,000+ | 纯为凑行数的格式变化，不减少逻辑；与“删掉代码库”目标不符，标为不可取 |
| 删除 README/AGENTS/locale 元数据/包配置 | 868 | 发布文档、插件元数据与维护约束，不是可删功能 |

## 验证命令图例

- **V-ssh**：`pnpm --filter ./packages/dsh-ssh typecheck && pnpm --filter ./packages/dsh-ssh test`
- **V-tb**：`pnpm --filter ./packages/dsh-task-board-ssh typecheck && pnpm --filter ./packages/dsh-task-board-ssh test`
- **V-all**：`pnpm typecheck && pnpm lint && pnpm test && pnpm test:standards && pnpm emoji:check`
- **V-i18n**：`pnpm i18n:check`
- **V-bench**：`node benchmarks/ssh/run.mjs --filter=probe,session.remote-read`，与 `benchmarks/ssh/baseline.json` 中同机基线比较中位数；改动嵌入脚本后必须跑。
- **V-ui**：`pnpm build` 后在真实 GUI 以同一视口/主题抓 Before/After 截图并逐项比对（按 dsh-web-web-qa 的 CDP 流程）；CSS 候选不可只靠 jsdom 测试判定。
- 所有合并到主干的改动最终至少跑：`pnpm typecheck && pnpm lint && pnpm test && pnpm test:standards && pnpm docs:check && pnpm i18n:check && pnpm emoji:check`。

## 执行顺序建议

1. 先做零行为风险项：dead-code（86 行）、未使用 CSS 类（39 行）、无断言变化的测试 setup helper 合并（285 行）。
2. 再做低/中风险 duplication 提取（466 行），每批只动一类文件，并按 V-ssh/V-tb/V-bench 验证。
3. CSS 重复声明合并与重复测试删除放到最后，分别以视觉回归和独立审阅为门槛；不纳入保守目标。
4. 接受结论：该仓库在“不改行为、不降测试/安全”约束下只能压缩约 0.9k-1.5k 行，无法达到 50%；若要继续推进，必须在产品层删除功能或重写架构（例如生成式共享 remote/local parser），这不是本次删减候选清单可以安全覆盖的范围。

## 执行结果（2026-12-18，提交 5e31e973c..5307ee0d0）

已执行的安全删减：
- 未引用 locale 键（22 个 × zh/en，另删 dsh-i18n ru 镜像 22 行）：-66 行
- 未使用 CSS 类（9 个选择器规则 + panel `.iconButton`）：-46 行
- 死导出、controller 死状态与测试 helper 死字段：-50 行
- 4 个测试文件重复 setup 合并（remote-projects-ui/manager/routes、session-meta-ui）：-249 行，it/describe 标题、断言与 Given/When/Then 序列逐条不变
- 嵌入脚本公共 prelude 去重（remote-scripts.ts）：净 -105 行，生成脚本逐字节等价
- sliceSessionPage 共享 page builder、manager host-turn 请求 helper、tools tunnel schema 共享：-42 行
- 客户端 controller 的 `sendSteerPrompt` / `startPromptTurn` 共用目标校验、发送帧与图片上传 helper（提交 `13a603413`）：-15 行
- 任务看板 12 个测试文件的 cleanups/afterEach/scratch 样板收敛到 `tests/support/scratch.ts`（提交 `8f8070dec`）：-68 行
- 终端帧解析 helper、fake-ssh 上传/下载方法、connection-pool 测试引擎夹具复用（提交 `e60a0a81e`）：-15 行

合计净减 656 行（相对删减轮开始前，约基线 66,883 行的 0.98%）。按基线同口径统计当前 git 跟踪行数：dsh-ssh 51,797 + dsh-task-board-ssh 20,082 = 71,879 行；相对基线 66,883 净增 4,996 行，因为 2.3/2.4 新增了约 4,540 行属性/不变量测试以及约 330 行常驻 worker 源码。即使达到审计现实上限 1,476 行也只有 2.2%，50% 目标在不删功能/测试保障的前提下不可达。

未执行项：CSS 重复声明块合并（约 473 行，高风险，需同视口/主题截图回归）、可选重复测试删除（约 127 行）、其余客户端 duplication（约 200–300 行，中风险）。

## CSS 重复声明合并执行结果（2026-12-18，提交 31e2c3ecb）

用户授权高风险 CSS 合并并按 ui-screenshot-verify 做同视口/主题 Before/After 截图验证后执行：

- `remote-projects.module.css`：30 组、移除 55 条规则，2910 -> 2629 行（-281）
- `panel.module.css`：15 组、移除 21 条规则，1123 -> 1018 行（-105）
- `dsh-task-board-ssh/src/client/ssh.module.css`：7 组、移除 13 条规则，592 -> 513 行（-79）
- 合计 52 组、89 条重复规则合并，净减 465 行（+52/-517）。只在同一 at-rule 上下文、声明体逐声明完全一致时合并；选择器并入组内第一条规则位置，保持每个选择器 specificity 不变。

验证：

- `pnpm --filter @linxin666/dsh-ssh test`：512 通过；`pnpm --filter @linxin666/dsh-client-ui-task-board-ssh test`：320 通过；两包 typecheck 通过。
- `oxlint --deny-warnings` 无告警；`node scripts/test-standards.mjs --check`：631 文件/7103 测试 OK；`pnpm docs:check`、`pnpm i18n:check`、`pnpm emoji:check` 全绿。
- 真实 DSH Web GUI（780x473，同主题，浏览器 clip @2x）：
  - SSH 面板主机列表静态与悬停“导入 ~/.ssh/config”：After 与 Before 的 SHA-256 完全一致（`fced3a78...`、`8ce16d00...`）。
  - 远程会话“会话面板”弹层与右侧栏“文件”树：SHA-256 完全一致（`071a8bdd...`、`44198e09...`）。
  - 远程会话消息视图：屏蔽同步状态文案（“新远程会话”变为“已增量同步”）与侧栏滚动条边缘后，像素差 0。
  - 右侧栏起始页：屏蔽侧栏滚动条边缘后，像素差 0。
  - 新建任务弹窗“在远程主机上执行”SSH 目标表单区域：像素差 0。

截至本提交，两个包的 git 跟踪行数为 71,608（dsh-ssh 51,518 + task-board 20,090），基线为 66,883；净增 4,725 行来自 2.3/2.4 新增属性/不变量测试与常驻 worker。50% 目标仍不可达。

## 客户端 UI 去重执行结果（2026-12-18，提交 1f0433d7c）

用户授权的高风险 UI 重构已完成，保持渲染 DOM、CSS class、aria 属性与公开导出不变：

- `DeviceSelector.tsx`：438 -> 409 行（-29）；`SidebarDeviceAction` 与 `HeroDeviceOption` 共用 `useDeviceMenu` 与 `checkSlot`，统一打开/关闭、加载、定位、选择后关闭、Esc/外部点击与焦点恢复。
- `HeroRemoteControls.tsx`：356 -> 287 行（-69）；与 `RemoteComposer.tsx`（1116 -> 1045，-71）共用新增 `popover-shared.tsx`（148 行）中的 `usePopoverMenu`、`PermissionMenuItems`、`ModelMenuList`（含 RemoteComposer 的 contextWindow meta 与选择后 textarea 聚焦）。
- 四文件合计 +265/-286，净减 21 行。

验证：

- `pnpm --filter @linxin666/dsh-ssh test`：512 通过；`pnpm --filter @linxin666/dsh-client-ui-task-board-ssh test`：320 通过；两包 typecheck 通过；oxlint `--deny-warnings` 无告警；test-standards 631 文件/7103 测试 OK；docs/i18n/emoji 门禁全绿。
- 真实 DSH Web GUI（780x473，同主题）Before/After：
  - 侧栏设备下拉：像素差 0。
  - 会话 Hero 设备下拉（本机/远程）：仅图标抗锯齿（最大通道差 26，44 像素）与 mac 动态同步状态（“同步中...”变为已同步主机名），菜单结构一致。
  - Hero 模型与权限弹层：最大通道差 <= 16，绝大多数像素差 1-2（仅抗锯齿），无布局或文案变化；Hero 本机/远程主区域最大通道差 <= 2。
  - 远程输入框权限/模型弹层：最大通道差 <= 4（模型弹层仅 1 像素差 1）。
  - 交互回归：设备下拉本机 <-> mac 切换后正确关闭并更新；权限选择“只读”再恢复“完全权限”后弹层关闭且 textarea 获焦（输入 x 验证）；模型弹层 Esc 与点选当前模型均关闭且 textarea 获焦（输入 y/z 验证）；草稿已清空，权限与设备恢复原状态。

截至本提交，两个包的 git 跟踪行数为 71,587（dsh-ssh 51,497 + task-board 20,090），相对授权前（72,073）净减 486 行；相对基线 66,883 仍净增 4,704 行（来自 2.3/2.4 测试与常驻 worker）。连同此前 656 行安全删减，累计删减 1,142 行；50% 目标仍不可达。

## 2026-12-19 第三轮安全删减执行结果（提交见本轮 git log）

在保持「不改行为、不删测试断言、不降安全边界、不改公开契约」的前提下，本轮执行 8 项安全删减/等价去重（共 11 个文件，净减 29 行）：

- `TerminalTab.tsx` / `TransferTab.tsx` 重复的 host 加载 effect 抽到 `panel/helpers.ts` 的 `usePanelHosts`：-11 行
- `HostFormDialog.tsx` / `KeysTab.tsx` 重复的 modal footer 抽成 `ModalFormFooter`：-3 行
- `connection-pool.ts` 两处重复的取消结果对象抽成 `cancelledResult()`：-11 行
- `sidebar-mount.tsx` 两处相同 detach/restore 分支合并：-9 行
- `SidebarRemoteProjects.tsx` 内部提取 `sessionDisplayTitle` 与 `openSession`：-8 行
- `routes.ts` 提取 `queryAliasCwd` 与 `errorMessageOf`：-3 行（含 18 处错误消息表达式收敛）
- `locales.ts` 删除未引用键 `projects.device.remoteCount`（zh/en）+ `dsh-i18n` ru 镜像：-3 行
- 跳过项（证据见本轮子任务报告）：`stream-exec.ts` 已无 zstd/gzip 重复（实为无此代码）；`connection-pool.ts` hop teardown 两处语义不同合并会改异常传播；`RemoteRightSidebar`/`SidebarRemoteProjects` 无共同摘要 helper；`panel/controller.ts` tab patch 提取净收益 ≤ 0；`api.ts` 析帧语义刻意不同，合并会触碰 #1950 关闭语义；未使用 CSS 类与未引用声明已为 0。

### 50% 目标算术（2026-12-19 复核）

- 50% 目标为不超过 33,442 行（基线 66,883 行的一半）。
- 当前两包 `git ls-files` 已跟踪行数 73,327（dsh-ssh 53,241 + dsh-task-board-ssh 20,086）；加上本轮新增未跟踪测试文件（1,640 行）合计 74,967 行。
- 当前 src 合计 42,890 行（dsh-ssh 33,154 + dsh-task-board-ssh 9,736），已高于 33,442 的 50% 门槛 9,448 行。
- 即使把所有测试、文档与配置全部删光（两者都不允许），仅 src 仍超出门槛 9,448 行；按审计现实上限（约 1,476 行）也最多只会到 71,851 行，远高于 33,442 行。
- 累计安全删减：上一轮 656 + CSS 465 + UI 去重 21 = 1,142 行，本轮再减 29 行，合计 1,171 行（约基线的 1.75%）。**50% 目标在不删功能/不降测试与安全边界的前提下不可达**。

## 零损精简最终执行与口径校准（2026-12-21，最新事实）

用户在 2026-12-20 全量审计后明确选择：只拿「零损」精简（表 A + B1 + B2），**不做 C3/C4/C5 等产品功能裁剪**；上方 2026-12-18 至 2026-12-19 的旧执行结果保留为历史记录，其中 2026-12-18 `5e31e973c` 那轮 CSS 合并曾误删 `css` 的 `diff_*` 动态键 动态查找引用的 `.diff_*` 规则导致 diff 行失色（本轮 `3a41bc5a1` 已恢复并加回归测试，`67fa71f52` B2 改用计算样式与像素等价硬门禁）。50% 删行目标已由用户主动降级放弃，不追求破坏性砍功能。

### 表 A / B1 / B2 实际落地与精确净减行数

| 项目 | 提交 | 净行数变化（实测 `git diff --numstat`） | 范围与验证 |
| --- | --- | --- | --- |
| 表 A 零调用导出与未用 locale 键 | `d3dd6b269` | 两包 `src` **净 -34 行**、`tests` **净 -3 行**（合计两包 -37）；另 `dsh-i18n` 删 1 行 `ru` 键 | 删除经全仓引用核对为零调用的导出与未用文案；删后新增测试与门禁全过 |
| B1 远端 parser 构建期单源 | `a65f3a5d2` | 两包 `src` **净 -659 行**（`remote-scripts.ts` -679 + 新增 `session-parser-source.ts` +20；另有包根 `session-parser-source-plugin.mjs` 非 `src` 目录文件 +23 行） | 用构建期 `ts.transpileModule`（ES2018/CommonJS）把 `session-parser.ts` 编译成字符串注入远端脚本调用 `__SP.parseSessionJsonl` / `sliceSessionPage` / `createSessionJsonlProjector`，删除 667 行远端 parser 副本与 34 行重复窗口切片，根治双写漂移（C-24） |
| B2 同声明 CSS 合并 | `67fa71f52` | `remote-projects.module.css` **净 -43 行**（8 insertions / 51 deletions，均在 `src`） | 贪心采纳 8 组无冲突合并；62,405 DOM 元素在桌面与触屏两种媒体配置下计算样式 0 差异，`lightningcss` 导出键与哈希类名 100% 不变，3 组 Before/After 截图 SHA-256 完全相同 |

- 两包 `src` 纯零损精简净减合计：**34 + 659 + 43 = 736 行**（超过用户接受的 ~680-700 行零损目标）。若连同两包 `tests` 净减 3 行与 `dsh-i18n` 的 1 行 `ru` 键计算为 **740 行**（另有非 `src` 的构建插件文件 +23 行未扣减）。
- 口径透明：若直接比较基线 `bd8d95738` 与当前 HEAD 的两包 `src` 全量 diff（把同期修 bug 的加固、性能缓存/并发、迁移安全逻辑的新增行一起算进来），实测为新增 **+2043** 行、删除 **-1453** 行，净变化 **+590** 行。也就是说，纯零损删减确实删掉了 736 行源码，但用户优先级更高的稳定性加固与性能优化在 `src` 里新增了更多代码——本文件把「零损净删行数」与「全量 src 净变化」分开如实报告，不混称。

### 明确未做的产品裁剪（C3 / C4 / C5 全部保留）

- **C3 旧自绘远程会话回退视图：保留**。作为宿主缺少镜像路由、镜像输入带图片以及右侧栏侧边对话的回退视图继续使用并运行测试。
- **C4 右侧栏侧边对话（`fork-side`）：保留**。右侧栏侧边对话功能与 `fork-side` 宿主桥调用完整保留。
- **C5 三个兼容旧工具 `task_board_ssh_target` / `task_board_ssh_status` / `task_board_ssh_follow_up`：保留**。连同统一入口 `task_board_ssh` 在内的 `SSH_TOOL_NAMES`（`src/host/tools.ts:15`）四个工具名完整保留并通过测试，未删任何模型可见旧工具。
