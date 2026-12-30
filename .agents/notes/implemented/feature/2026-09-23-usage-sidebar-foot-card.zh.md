# Agent Note: 使用统计侧栏速览卡

Status: implemented

位置部分已被 [usage foot card above the Settings row](2026-09-23-usage-foot-card-above-settings.md) 取代：卡片现位于「设置」行上方；DOM 挂载决策保持不变。

更新提醒部分已被 [usage inline update with aggregated release notes and DSH-matched target](2026-12-26-usage-inline-update-and-aggregated-notes.md) 部分取代：第 7 条的 GitHub 发布说明外链与下文两条更新相关备选已被内联的「匹配 DSH 本体版本」更新流程取代；提醒的位置与安静的失败关闭检查保持有效（轮询节奏与缓存期由上述取代笔记更新为 5 分钟可见轮询、2 分钟阈值聚焦/可见重查与 2 分钟负缓存）。

部分取代了 [usage sidebar surface removed](../simplification/2026-09-18-usage-sidebar-surface-removed.md)：侧栏入口行、其可折叠面板与仅为该入口存在的 entry-core `actions` API 保持移除，但侧栏重新拥有一个用量界面——一张紧凑速览卡。

## Problem

2026-09-18 的移除让用量概览只能从设置分区进入：侧栏不再有价格信号，用户明确要求把卡片以重新设计的形式加回来。难点在于响应这一诉求时不重新引入移除决策否决的东西：与设置页重复的常驻导航行、常驻可折叠面板，以及只为那一行存在的 entry-core `actions` 机制。

## Decision

1. 新界面新形态（[侧栏入口移除](../simplification/2026-09-18-usage-sidebar-surface-removed.md)）：`packages/dsh-usage/src/client/UsageFootCard.tsx` 渲染一张安静卡片，有两种持久化状态——展开（默认）：价格优先头条（今日人民币估算消费，尚无可计价记录时回落今日 tokens，都没有则显示零行），展开态标明为估算并在悬停给出统计口径提示，下方为 tokens/调用次数行（数字紧凑格式化，口径在悬停 title）与当前提供方余额（优先今日消费最高者，否则取当前会话路由；其余折叠为 +N，完整列表在悬停 title），峰谷行末尾（无峰谷行时为卡片最后一行末尾）放相对更新时间戳（刚刚 / N 分钟前 / 具体时刻，悬停给绝对时间）；收起：一行摘要条，含仪表盘图标、消费提供方解析后的名称、指标标签与头条数值。右上角箭头通过一个 `dsh-usage.foot-card.collapsed` localStorage 标志切换状态。卡片主体是单个 `<button>`：点击时优先在集成父级可用时调用 `webUiExtensions.open('dsh-usage')`，由原生设置 store 选中 Usage 页签并打开稳定的 `web-ui-plugins` 分区；没有该服务时 `foot-card-mount.tsx` 的 `openUsageSettings` 保留直接 `openSection('dsh-usage')` 路径，父服务拒绝原生导航时兜底以父服务本地化标签定位 `web-ui-plugins`。这些路径之下的 DOM 回放激活启动器——优先选 `button[aria-haspopup='dialog']` 触发器而非席位第一个按钮，避免把账户行误认成齿轮——跟随菜单启动器首项，再点击带目标分区本地化标签的导航行；已打开的面板不会被误关，缺行时面板停留在默认分区。细节只留在设置分区：卡片本身不带刷新按钮与页签。主体按钮与箭头是兄弟节点——按钮里嵌按钮是非法 HTML，旧入口行的复合 `actions` API 正源于此陷阱。
2. 位于「设置」下方（位置事实已被上方取代标记覆盖：容器现直接插在「设置」席位之前）：外壳底部区域没有 `sidebar.settings` 下方席位（`sidebar.footer.action` 叠在它上面），因此 `foot-card-mount.tsx` 把容器追加为底部区域最后一个子节点，并通过共享 body-mutation 中枢自愈——外壳重绘时重新落座、整块面板重建后重新锚定。容器是普通 DOM 加自持 React root，从不干扰外壳 reconciliation；DOM 级幂等保证重复 apply 只挂一次。dsh-usage 的 `body-mutations.ts` 同步目标回到 sync-shared 清单。
3. 共享数据与宽松节奏：卡片读取与 apply 主体为设置分区接好的同一 store 与 single-flight 轮询路径（并发相同 GET 共享一个请求，序号守卫吸收交错调用），并仅在元素进入视口且页面可见时以 300 秒周期轮询，因为侧栏底部常驻挂载。当前节奏与可见性规则归 [可见性轮询笔记](../bug-fix/2026-12-23-dsh-usage-visible-only-polling.md) 所有。`enabled` 为 false 或概览接口返回 404（host 半区未开）时渲染 null；其它传输错误保留上一份快照，首次加载前则显示一行安静错误。收起态在加载与失败时显示卡片名称和本地化状态文案，而不是只显示「—」。客户端激活时也会主动预热首次概览请求，使仪表盘不依赖卡片的可见性观察器。
4. 收起后的 56px 栏轨通过 `data-sidebar-collapsed` 祖先门控隐藏卡片，沿用旧条的栏轨行为。
5. 语义属性：卡片输出 `data-dsh-plugin="usage"` 与 `data-dsh-part="foot-card"`，以及裸值 `foot-card-main` / `foot-card-toggle` / `foot-card-strip` / `foot-card-usage` / `foot-card-balances` 部件行；契约新增这些行，旧 `data-dsh-usage-entry` / `data-dsh-usage-view` 锚点从 usage 插件行移除。
6. 文案：新增五个 zh 键（`usage.foot.cost`、`usage.foot.noData`、`usage.foot.open`、`usage.foot.collapse`、`usage.foot.expand`）并配 en 镜像与 ru 语言包条目，其余复用已有键。
7. 更新提醒（第 7 条被部分取代，见 [usage inline update with aggregated release notes and DSH-matched target](2026-12-26-usage-inline-update-and-aggregated-notes.md)）：卡片在展开态用量按钮上方、收起态一行摘要上方挂一个兄弟控件，仅在 `/api/dsh-usage/update` 报告存在兼容的更新版本且 `target` 可经 registry 原地更新时显示。宿主从 `@linxin666/dsh-usage` 清单读取运行中家族版本，找到兼容更新时缓存计划一小时、未找到时只缓存两分钟并在失败时不缓存直接失败关闭；浏览器在页面可见时每 5 分钟刷新固定同源路由，失败 1 分钟重试，可见性恢复、窗口聚焦或联网且距上次检查满 2 分钟时立即重查（预下载状态轮询仅在弹窗打开或任务运行中进行）。已被取代的旧事实（旧行为：点击外链打开最新 GitHub 发布说明、绝不写 profile 也不重启 DSH）：该控件现为 `<button>`，点击打开页内弹窗，聚合展示 `(current, targetVersion]` 的更新说明并在后台把包预下载进 pnpm store；安装与任何重启只在用户显式确认后通过官方 `pluginManager.updateBundle` 与 plugin-manager 重启方案执行。收起摘要条在提醒旁保持自身单行内容不变。

## Alternatives considered

- 注册进 `sidebar.footer.action` 槽位（位于「设置」上方）。位置否决：用户当时要求在「设置」下方，该槽位只叠在设置席位上方；DOM 挂载也让卡片不依赖槽位注册顺序，代价是自行维护落座自愈。
- 通过 git revert 恢复已移除的入口行加可折叠面板。否决：那正是移除笔记退休的设计——与设置页重复的常驻导航槽位，外加 entry-core `actions` 机制。速览卡在不引入重复界面的前提下回答了同一个需求。
- 在卡片上加刷新动作（像旧行那样）。否决：正是那个控件让入口核心长出了复合 `actions` API；整卡点击进入有 Refresh 按钮的设置分区加上 300 秒可见轮询已经覆盖需求。箭头收起开关保留，因为它与主体按钮是兄弟节点而非子节点。
- 收起标记复用退休面板的 `dsh-usage.sidebar.collapsed` 存储键。否决：移除笔记已宣布该值失效，复活它会把九月份的收起选择悄悄继承到语义不同的新界面上；新的 `dsh-usage.foot-card.collapsed` 从零开始。
- 收起栏轨显示紧凑角标而不是隐藏。作为噪音否决：56px 栏轨放不下可读的金额文本，且栏轨已经把每个插件挤成图标。
- 在提醒中调用插件管理器的更新接口（被部分取代，见 [usage inline update](2026-12-26-usage-inline-update-and-aggregated-notes.md)）。当初否决是因为独立安装的 dsh-usage 不依赖该插件，且只读 registry 检查不需要安装、profile 或更新权限；其「npm `latest` 聚合包即发布来源」的假设后来也暴露出 `engines.dsh` 排除当前宿主时的风险。这些顾虑现在这样化解：主更新路径用官方进程内 `pluginManager.updateBundle` 加 `listVersions` 匹配出的兼容版本，而不走网关 `/update` 的写死 pin；只有 `updateBundle` 不存在时才在核实 npm `/latest` 等于目标版本后碰网关；重启一律先读方案并遵守 `manual`。独立 `dsh-usage` 既没有 `updateBundle` 也没有网关时会明确报无可用更新通道，而不是崩溃。
- 从提醒原地更新（被部分取代，见 [usage inline update](2026-12-26-usage-inline-update-and-aggregated-notes.md)）。当初否决是因为这块界面是安静速览，安装或重启应归属插件管理流程；「不打扰速览」的诉求由以下设计保住：预下载严格只写 pnpm store（不改 profile 不碰运行态）、只有用户点击后才打开说明与执行安装、重启必须先读方案确认（`manual` 绝不自动重启），同时把原先「去 GitHub 手动装」改为经官方 `updateBundle` 原地更新。
- 只靠 DOM 进入面板，只把触发器选择器收窄到 `button[aria-haspopup='dialog']`。作为唯一路径否决：`settings.launcher` 的占用者会把外壳齿轮整个替换掉，届时没有对话框触发器可点，只能通过菜单项进入；store 席位不猜标记也能回答同一个问题。

## Consequences

- 侧栏重新拥有速览加网关：宽列在「设置」上方（位置由上文笔记更新），栏轨中不出现。移除笔记的「无入口行」事实仍成立；其「分区关闭时不轮询」结论终止——插件启用期间只要元素在视口内且页面可见，卡片每 300 秒轮询一次。
- 点击先找集成父级，再驱动设置外壳的 store 席位而非其标记：`webUiExtensions.open` 先选中 Usage 再调一次 `openSection('web-ui-plugins')`，独立安装保留 `openSection('dsh-usage')`。它们下面的 DOM 回放仍是外壳 DOM 回放（触发器点击加本地化导航行匹配）而非 SDK API：外壳改设置区 class 或导航结构时，点击退化为打开空白而不是报错。
- 早期点击曾激活设置席位第一个按钮，当账户行占用 `settings.launcher` 时会打开账户菜单；store 路径淘汰了这一类误点。
- 卡片容器在停用或宿主半区关闭期间保持挂载但为空；重新启用无需刷新即可重绘。
- README 三件套、包描述、语义属性契约与 ru 语言包随改动同步。

## Testing

- `packages/dsh-usage/tests/foot-card.spec.tsx`：内容规则（消费头条、tokens 回退、零消费日行、余额上限与溢出折叠、未配置提供方排除）、点击跳转、语言切换、收起往返（摘要内容、消费提供方命名及其无 tokens 回退、持久化标志、重挂恢复、摘要点击跳转、收起加载/失败状态、收起更新提醒、相对更新时间戳、口径提示、余额选路）与可见性门控（停用、404、错误行、保留旧快照）。`period.spec.ts` 的挂载夹具会在断言窗口与手动刷新请求计数前等待激活时预热完成。
- `packages/dsh-usage/tests/update.spec.ts`、`update-notes.spec.ts`、`update-runner.spec.ts`、`update-notice.spec.tsx` 与 `apply.spec.ts`：semver 排序、registry 失败 fail-closed、DSH 兼容 `listVersions` 选目标（不兼容 npm latest、prerelease、bundle 与 `not-updatable` 过滤）、只写 store 预下载去重/冷却/停止中止、聚合说明解析与主备源、原生 `updateBundle` 更新加 HMR 磁盘校准与持久化、回环/POST 路由门禁，以及更新提醒 `<button>` 打开聚合说明弹窗而非 GitHub 链接（`update-notice.spec.tsx` 与 `routes.spec.ts` 中原先针对旧 `<a>` 的断言已改为目标/版本隐藏与更新路由 `no-store` 围栏断言）。
- `packages/dsh-usage/tests/foot-card-mount.spec.tsx`：位于「设置」席位上方、重复挂载无操作、节点插到卡片与设置之间及整面板重建时自愈、dispose、store 路径（账户行占用启动器时席位句柄打开分区且不点击账户行；席位抛错回退 DOM）、席位查询的降级形态（未注册、无 store、已拆解注册表）与设置导航回放（优先对话框触发器而非旁边菜单、无齿轮时跟随账户菜单首项、绝不把已打开面板关掉、不点陌生行）。
- 真实 GUI 证据：记录在该改动的交付报告中。
