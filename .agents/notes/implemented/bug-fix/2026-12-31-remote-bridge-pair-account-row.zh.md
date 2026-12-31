# Agent Note: 侧栏账户行上的配对二维码入口

Status: implemented

## Problem

提交 `628d51a7c`（2026-12-26）用 `pair-entry-seat.tsx` 把侧栏配对二维码按钮落座在账户启动行（`triggerRow`，即「已登录 DeepSeek」行）右端，操作者可以在原本就使用的行上一键打开配对。提交 `00441feb5`（2026-12-30，DSH 0.4.1-alpha.1 适配，随 v0.4.44 发布）为去掉 DOM 落座与 `:has()` 规则，把它移回官方 `sidebar.footer.action` 槽位。在宿主 0.4.1-alpha.1 中，`SidebarRoot` 在两种宽度下都把 `footerActions`（`sidebar.footer.action`）渲染在 `settingsArea`（`sidebar.settings`）上方，且没有在 `triggerRow` 内声明内联槽位，于是图标落到了用量底卡与账户行上方，与其他底栏占据者争抢位置，破坏了既有点击习惯。拥有者要求恢复账户行落座。本篇部分取代 [侧栏底栏配对触发器与远程连接设置卡并存](2026-12-18-remote-bridge-sidebar-pair-trigger.md) 中的 `sidebar.footer.action` 落位以及 [DSH 0.4.1-alpha.1 适配](../process/2026-12-30-dsh-0.4.1-alpha.1-adaptation.md) 中 `dsh-remote-bridge` 的槽位选择；两篇笔记其余仍然成立的决策继续交叉链接并保持有效。

## Decision

`dsh-remote-bridge` 在 `ctx.effect` 清理器内通过 `mountPairEntrySeat`（`src/client/pair-entry-seat.tsx`）挂载侧栏配对入口，不再注册进 `sidebar.footer.action`：

- **宽栏账户行。** 容器（`[data-dsh-remote-bridge-seat]`、`css.seat`、`data-wide="wide"`）作为 `triggerRow`（`[class*="footArea"]` 内 `[class*="settingsArea"] [class*="triggerRow"]`）的最后一个子节点。自身 CSS 只定义 `.seat` 盒子（`width: var(--pair-seat)`、`height: var(--pair-seat)`、`flex: none`，以及 `[data-wide='wide']` 上的 `margin-inline-start: auto`），不使用 `:has()` 或宿主类名选择器，满足 Blink `:has()` 选择器卫生门禁。宿主启动按钮自身的 flex 尺寸（`flex: 1` 配 `min-width: 0`）与文字省略号规则分配剩余宽度，使 36px 圆形触发器停在行右端，既不挤压也不覆盖账户文字。
- **折叠窄栏回退。** 当 `button[data-collapsed]` 为 `"true"`、`triggerRow` 带 `railRow` 类或 `triggerRow` 缺失时，容器移到 `footArea` 的第一个子节点（`data-wide="rail"`），位于宿主纵向 flex 堆叠中 `footerActions` 的正上方。折叠后的 `triggerRow` 只有 36px 宽且已容纳 36px 账户头像，因此在其它插件占用 `footerActions` 时也不会把窄栏撑出横向溢出。
- **自愈与干净卸载。** `place()` 由 `subscribeBodyInvalidations` 失效回调与语言订阅驱动重跑；它只搬动自有容器，不重排也不改挂任何 React 拥有的壳层节点，重复挂载幂等（第二次挂载返回空操作），清理器会退订两处监听、卸载 React root 并移除容器。
- **面板与设置卡不变。** `PairEntry` 保持 36px 圆形按钮（`border-radius: 50%` 配 `corner-shape: round`）、`data-dsh-plugin="remote-bridge"`、`data-dsh-part="entry"` 以及本地化的「配对手机」/「Pair a phone」标签。它与 `settings.remoteConnection.extensions`（`id: 'remote-bridge-ios'`、`order: 20`）共用 `usePairPanel` 与 `PairPanel`（`GET /remote-bridge/pair/token`、官方无头 `Modal`），两处入口各自维护独立的开关与取码状态。

## Alternatives considered

注册进官方 `sidebar.footer.action`（v0.4.44 的状态）被拥有者否决：宿主 0.4.1-alpha.1 在 `triggerRow` 内没有槽位，`sidebar.footer.action` 永远渲染在 Settings 上方的 `footerActions`，到不了账户行；去掉 DOM 观察器并不能去掉这个位置代价。

折叠窄栏下仍把落座留在 `triggerRow` 内被否决：`triggerRow.railRow` 只有 36px 宽且已容纳 36px 头像按钮，两个 36px 控件排在同一条 flex 线上会横向溢出 35-36px 窄栏。把落座移到 `footArea` 纵向列顶部可以让每个控件独占一行居中的 36px 线。

把 `sidebar.footer.action` 里的注册项用绝对或固定定位盖到账户行上被否决：它不参与 flex 布局，可能遮挡 `ConnectionIndicator` 或 `DesktopUpdateIndicator` 状态胶囊，并会在侧栏宽度过渡动画与皮肤覆盖时错位。纯 flex 流配合只作用于 `.seat` 自身的 CSS 盒子避开了这些耦合。

## Consequences

在宿主 0.4.1-alpha.1、`http://127.0.0.1:8099` 上（重新构建 `packages/dsh-remote-bridge` 并在新建 CDP 标签页忽略缓存刷新，未重启 `dsh web`）实测：1280x800 宽栏下二维码按钮在 `triggerRow` 内（x=236..272、y=750..786，所在行 y=746..790），「已登录 DeepSeek」文字 `clientWidth = scrollWidth = 111`（未截断），文字右端到二维码左端间距 76.7px。窄栏下二维码位于 x=9.5..45.5、y=704..740，在头像正上方居中（`railCenterDelta = 0`，垂直间距 8px，无窄栏溢出），重新展开后自动回到 `triggerRow`。390x844 移动端打开抽屉后，二维码位于视口内账户行右端，`document.documentElement.scrollWidth === 390`。

通过 CDP 真实鼠标输入点击宽栏二维码按钮成功打开配对弹窗，`data-dsh-qr-value` 带非空的有效配对链接且未作为文本出现在弹窗里，按 Escape 后弹窗关闭。桌面与移动端检查中未捕获页面异常均为 0；加载时观察到的 404 控制台错误来自无关的停用路由（`/api/pet/pets`、`/advisor/state`）。单元测试覆盖宽栏/窄栏落位、无 `data-collapsed` 时的 `railRow` 回退、重建后的 `triggerRow` 重挂、语言切换、幂等挂载/卸载、未注册 `sidebar.footer.action` 以及不含 `:has()` 的落座 CSS。
