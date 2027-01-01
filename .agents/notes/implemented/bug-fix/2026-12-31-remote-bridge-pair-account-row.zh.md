# Agent Note: 原生侧栏底栏槽位中的配对二维码入口

Status: implemented

## Problem

提交 `628d51a7c`（2026-12-26）用 `pair-entry-seat.tsx` 把侧栏配对二维码按钮落座在账户启动行（`triggerRow`，即「已登录 DeepSeek」行）右端，操作者可以在原本就使用的行上一键打开配对。提交 `00441feb5`（2026-12-30，DSH 0.4.1-alpha.1 适配，随 v0.4.44 发布）为去掉 DOM 落座与 `:has()` 规则，把它移回官方 `sidebar.footer.action` 槽位。在宿主 0.4.1-alpha.1 中，`SidebarRoot` 在两种宽度下都把 `footerActions`（`sidebar.footer.action`）渲染在 `settingsArea`（`sidebar.settings`）上方，且没有在 `triggerRow` 内声明内联槽位，于是图标落到了用量底卡与账户行上方，与其他底栏占据者争抢位置；拥有者在 2026-12-31 的笔记中要求恢复账户行 DOM 落座。宿主 0.4.1-alpha.2 仍未在 `triggerRow` 内提供列表槽位，但本次经明确授权的原生特性收口再次移除 DOM 落座，改回官方 `sidebar.footer.action` 槽位，接受落在 Settings 上方的位置以换取零 DOM/CSS-hash 耦合。本篇取代账户行落位决策以及 [侧栏底栏配对触发器与远程连接设置卡并存](2026-12-18-remote-bridge-sidebar-pair-trigger.md) 的落位部分；两处入口并存的决策继续有效。

## Decision

`dsh-remote-bridge` 以原生槽位注册侧栏配对入口，不再挂载任何 DOM 落座：

- **原生底栏槽位。** `pair-entry-seat.tsx` 调用 `ctx.slots.inject('sidebar.footer.action', ...)`，并在回调中执行 `ctx.slots.register({ name: 'sidebar.footer.action', id: 'remote-bridge', order: 20, locale: 'remote-bridge', inject: () => ({ read, copy }) }, PairEntry)`。官方槽位提供 `wide` 与 `t`；注册与释放由宿主槽位生命周期管理，插件不再查询或改写宿主 DOM。
- **原生宽栏/窄栏布局。** `PairEntry` 保持 36px 圆形按钮（`border-radius: 50%` 配 `corner-shape: round`）、`data-dsh-plugin="remote-bridge"`、`data-dsh-part="entry"` 以及本地化的「配对手机」/「Pair a phone」标签。`.trigger[data-wide='wide']` 通过 `margin-inline-start: auto` 停在宽栏 `footerActions` 行右端；折叠窄栏下由宿主在底栏动作列中居中。不存在 `.seat` 包装、`createRoot`、`querySelector`、`body-mutations` 观察器、`:has()` 规则或宿主类名选择器。
- **面板与设置卡不变。** 与 `settings.remoteConnection.extensions`（`id: 'remote-bridge-ios'`、`order: 20`）共用 `usePairPanel` 与 `PairPanel`（`GET /remote-bridge/pair/token`、官方无头 `Modal`），两处入口各自维护独立的开关与取码状态。

## Alternatives considered

保留账户行 DOM 落座（2026-12-31 的状态）在 0.4.1-alpha.2 上被否决：它需要 `.seat` 包装、宿主类名选择器、MutationObserver 重新落座路径与 `:has()` 例外，而官方 `sidebar.footer.action` 槽位已完整覆盖生命周期与宽度变化。接受的代价是：二维码图标现在位于用量底卡与 Settings 上方的底栏动作行，不再紧邻账户登录按钮。

把 `sidebar.footer.action` 里的注册项用绝对或固定定位盖到账户行上被否决：它不参与 flex 布局，可能遮挡 `ConnectionIndicator` 或 `DesktopUpdateIndicator` 状态胶囊，并会在侧栏宽度过渡动画与皮肤覆盖时错位。

## Consequences

- 操作者可以从侧栏底栏图标（宽栏动作行右端、窄栏居中）或「设置 → 远程连接」的带标签按钮打开实时配对二维码弹窗。
- 在隔离的 checkout `dsh@0.4.1-alpha.2` 宿主上做过 After-only 视觉核对（全新 scratch `DSH_HOME`，未触碰运行中服务）：1280x873 下配对按钮盒为 `x=236..272, y=709.5..745.5`，位于 264px 底栏动作行右端；用量底卡位于 `y=745.5..827`，Settings 位于 `y=827..867`。点击图标后 `aria-expanded="true"`，二维码弹窗打开且 `data-dsh-qr-value` 非空；按 Escape 关闭。折叠窄栏下图标位于 `x=9.5..45.5, y=777..813`，带 `data-wide="rail"` 且在 Settings 上方，用量底卡隐藏，`document.documentElement.scrollWidth` 保持 1280，无横向溢出。
- 单元测试覆盖原生槽位注入/注册、宽栏/窄栏触发器渲染、二维码载荷隔离、无旧 DOM 落座以及槽位释放。
