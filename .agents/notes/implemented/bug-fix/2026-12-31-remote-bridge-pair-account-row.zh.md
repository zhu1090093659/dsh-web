# Agent Note: 侧栏账户行上的配对二维码入口

Status: implemented

## Problem

提交 `628d51a7c`（2026-12-26）用 `pair-entry-seat.tsx` 把侧栏配对二维码按钮落座在账户启动行（`triggerRow`，即「已登录 DeepSeek」行）右端，操作者可以在原本就使用的行上一键打开配对。提交 `00441feb5`（2026-12-30，DSH 0.4.1-alpha.1 适配，随 v0.4.44 发布）为去掉 DOM 落座与 `:has()` 规则，把它移回官方 `sidebar.footer.action` 槽位。在宿主 0.4.1-alpha.1 中，`SidebarRoot` 在两种宽度下都把 `footerActions`（`sidebar.footer.action`）渲染在 `settingsArea`（`sidebar.settings`）上方，且没有在 `triggerRow` 内声明内联槽位，于是图标落到了用量底卡与账户行上方，与其他底栏占据者争抢位置，破坏了既有点击习惯。拥有者要求恢复账户行落座。提交 `a1190ca18`（2027-01-01，DSH 0.4.1-alpha.2 原生接缝收口）再次移除 DOM 落座并改回官方 `sidebar.footer.action` 槽位；宿主 0.4.1-alpha.2 仍未在 `triggerRow` 内声明列表槽位，拥有者反馈二维码又离开了账户行，于是同日恢复账户行落座。为让落位不再因宿主换样式或 SDK 升级而反复漂移，落座随后改为只依赖渲染器稳定的 `data-slot` 包装与折叠属性，并加入原生 `sidebar.footer.action` 回退与已安装宿主契约测试。本篇部分取代 [侧栏底栏配对触发器与远程连接设置卡并存](2026-12-18-remote-bridge-sidebar-pair-trigger.md) 中的 `sidebar.footer.action` 落位、[DSH 0.4.1-alpha.1 适配](../process/2026-12-30-dsh-0.4.1-alpha.1-adaptation.md) 中 `dsh-remote-bridge` 的槽位选择，以及 [DSH 0.4.1-alpha.2 cohort 升级](../process/2027-01-01-dsh-0.4.1-alpha.2-cohort-upgrade.md) 中 `dsh-remote-bridge` 的落位事实；三篇笔记其余仍然成立的决策继续交叉链接并保持有效。

## Decision

`dsh-remote-bridge` 在 `ctx.effect` 清理器内通过 `mountPairEntrySeat`（`src/client/pair-entry-seat.tsx`）挂载侧栏配对入口，同时注册一个休眠的原生 `sidebar.footer.action` 回退条目：

- **基于稳定钩子的宽栏账户行。** 容器（`[data-dsh-remote-bridge-seat]`、`css.seat`、`data-wide="wide"`）作为设置启动行的最后一个子节点：它先解析 `[data-slot="sidebar.settings"]`（由官方渲染器输出），把 `[data-slot="settings.launcher"]` 的父元素当作启动行；若该槽缺失，则在 settings 槽内找包含设置触发按钮的行。窄栏状态取自 `[data-dsh-frame]` 的 `data-sidebar-collapsed="true"` 或启动按钮的 `data-collapsed="true"`。不使用哈希宿主类名或 `:has()` 选择器。`.seat` CSS 只定义 36px 盒子（`width: var(--pair-seat)`、`height: var(--pair-seat)`、`flex: none`，以及 `[data-wide='wide']` 上的 `margin-inline-start: auto`），宿主启动按钮自身的 flex 尺寸（`flex: 1` 配 `min-width: 0`）与文字省略号规则分配剩余宽度，使触发器停在行右端，既不挤压也不覆盖账户文字。
- **折叠窄栏回退。** 当帧或启动按钮报告折叠，或账户行缺失时，容器移到底栏区域（`[data-slot="sidebar.settings"]` 的祖先，或在 settings 槽缺失时用 `[data-slot="sidebar.footer.action"]` 的祖先）的第一个子节点（`data-wide="rail"`），位于 `footerActions` 正上方。折叠后的行只有 36px 宽且已容纳 36px 账户头像，因此堆叠在其上方不会撑出窄栏横向溢出。
- **自愈与干净卸载。** `place()` 由共享 `body-mutations` 子节点变更中心、只监听 `data-sidebar-collapsed` / `data-collapsed` / `data-slot` 属性的 `MutationObserver`，以及语言订阅驱动重跑。它只搬动自有容器，不重排也不改挂任何 React 拥有的壳层节点，重复挂载幂等（第二次挂载返回空操作）；清理器退订两处监听、断开观察器、卸载 React root、移除容器并释放落座存在信号。
- **不会丢失的原生回退。** `apply` 同时把 `PairEntryFallback` 注册进 `sidebar.footer.action`（`id: 'remote-bridge'`、`order: 20`、`locale: 'remote-bridge'`、`inject: read/copy`）。账户行落座挂载时它返回 `null`，稳定锚点缺失时用槽位下发的 `wide` 与 `t` 渲染 `PairEntry`，因此宿主 DOM 变化会退回到官方底栏槽位而不是丢失入口。
- **宿主契约守卫。** `tests/pair-seat-host-contract.spec.ts` 读取已安装的官方包，断言渲染器的 `data-slot` 输出、`sidebar.settings` / `sidebar.footer.action` / `settings.launcher` 槽位声明、账户按钮的 `data-collapsed={!wide}` 以及帧的 `data-sidebar-collapsed` 属性；SDK cohort 升级一旦移动其中任何一项，`pnpm test` 即失败，迫使适配器在发布前更新。
- **面板与设置卡不变。** `PairEntry` 保持 36px 圆形按钮（`border-radius: 50%` 配 `corner-shape: round`）、`data-dsh-plugin="remote-bridge"`、`data-dsh-part="entry"` 以及本地化的「配对手机」/「Pair a phone」标签。它与 `settings.remoteConnection.extensions`（`id: 'remote-bridge-ios'`、`order: 20`）共用 `usePairPanel` 与 `PairPanel`（`GET /remote-bridge/pair/token`、官方无头 `Modal`），两处入口各自维护独立的开关与取码状态。

## Alternatives considered

只注册进官方 `sidebar.footer.action`（v0.4.44 与 `a1190ca18` 的状态）被拥有者否决：宿主 0.4.1-alpha.1 与 0.4.1-alpha.2 在 `triggerRow` 内都没有槽位，`sidebar.footer.action` 永远渲染在用量底卡与 Settings 上方的 `footerActions`，到不了账户行；去掉 DOM 观察器并不能去掉这个位置代价。

继续使用哈希类名选择器（`[class*="settingsArea"]`、`triggerRow`、`railRow`）被否决：它们把落座绑到 CSS Module 哈希输出而不是渲染器稳定的 `data-slot` 契约，宿主一换样式或哈希就会让图标悄悄移位。锚定 `data-slot` 并观察折叠属性既保住账户行落位，又没有这层耦合。

折叠窄栏下仍把落座留在 `triggerRow` 内被否决：折叠后的行只有 36px 宽且已容纳 36px 头像按钮，两个 36px 控件排在同一条 flex 线上会横向溢出窄栏。把落座移到 `footArea` 纵向列顶部可以让每个控件独占一行居中的 36px 线。

把 `sidebar.footer.action` 里的注册项用绝对或固定定位盖到账户行上被否决：它不参与 flex 布局，可能遮挡 `ConnectionIndicator` 或 `DesktopUpdateIndicator` 状态胶囊，并会在侧栏宽度过渡动画与皮肤覆盖时错位。纯 flex 流配合只作用于 `.seat` 自身的 CSS 盒子避开了这些耦合。

## Consequences

在宿主 0.4.1-alpha.1、`http://127.0.0.1:8099` 上（重新构建 `packages/dsh-remote-bridge` 并在新建 CDP 标签页刷新，未重启 `dsh web`）实测：1280x800 宽栏下二维码按钮在账户行内（x=236..272、y=750..786，所在行 y=746..790），「已登录 DeepSeek」文字 `clientWidth = scrollWidth = 111`（未截断），文字右端到二维码左端间距 76.7px。窄栏下二维码位于 x=9.5..45.5、y=704..740，在头像正上方居中（`railCenterDelta = 0`，垂直间距 8px，无窄栏溢出），重新展开后自动回到账户行。390x844 移动端打开抽屉后，二维码位于视口内账户行右端，`document.documentElement.scrollWidth === 390`。

在宿主 0.4.1-alpha.2、`http://127.0.0.1:8099` 上（重新构建 `packages/dsh-remote-bridge`，新建 CDP 标签页，未重启 `dsh web`）实测：1280x873 宽栏下容器位于 x=236..272、y=823..859，是账户行（x=8..272、y=819..863）的最后一个子节点，「已登录 DeepSeek」启动按钮 `clientWidth = scrollWidth = 216`（未截断），`sidebar.footer.action` 中没有可见条目。折叠窄栏下容器位于 x=10..46、y=777..813（`data-wide="rail"`，底栏区域第一个子节点，居中于折叠后的行 x=10..46、y=821..857 上方），重新展开后回到账户行且 `data-wide="wide"`；`document.documentElement.scrollWidth` 保持 1280，无横向溢出。在真实页面临时移除三个 `data-slot` 属性后，落座卸载且原生 `sidebar.footer.action` 回退恰好渲染一个条目；恢复属性后落座回到账户行、回退隐藏。点击二维码按钮打开配对弹窗，`data-dsh-qr-value` 带非空的有效配对链接且未作为文本出现在弹窗里，按 Escape 关闭；未观察到 `remote-bridge` 控制台错误（其余错误来自无关的 `dsh-task-board-*` 落座注册与账户 404）。

单元测试覆盖仅由 `data-slot` 包装构建的宽栏/窄栏落位、仅属性变化的折叠/展开重挂、启动槽缺失、重建行重挂、语言切换、幂等挂载/卸载、落座挂载或缺失时回退可见性切换、已安装宿主契约守卫，以及不含 `:has()` 的落座 CSS。
