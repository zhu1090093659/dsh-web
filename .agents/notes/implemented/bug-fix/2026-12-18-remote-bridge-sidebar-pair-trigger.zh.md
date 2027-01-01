# Agent Note: 侧栏底栏配对触发器与远程连接设置卡并存

Status: implemented

## Problem

提交 7ab72cb0b 把 `dsh-remote-bridge` 配对入口收进官方「设置 → 远程连接」扩展卡一处，移除了 `sidebar.footer.action` 按钮。仓库拥有者习惯点击右下角侧栏图标一步打开 iPhone 配对二维码，刷新进入 0.4.30 后发现图标消失。

## Decision

`dsh-remote-bridge` 同时注册两个打开同一配对面板的客户端槽位：

- `sidebar.footer.action`（`id: 'remote-bridge'`）渲染 `PairEntry`：36px 圆形图标按钮，使用包内 `QrIcon`，`aria-label` 与 `title` 取自 `entry.label`（「配对 iPhone」），语义属性为 `data-dsh-plugin="remote-bridge"` / `data-dsh-part="entry"`。宽栏下 `order: 1` 加 `margin-inline-start: auto` 让它落在底栏行右端；折叠窄栏下在 36px 列内居中堆叠，并通过 `::after` 提供 44px 命中区域。
- `settings.remoteConnection.extensions`（`id: 'remote-bridge-ios'`，`order: 20`）保留 `RemoteConnectionExtension` 与带文字标签的「配对 iPhone」按钮不变。

上方第一条中 `sidebar.footer.action` 的落位曾被账户行 DOM 落座临时取代，随后由 [原生侧栏底栏槽位中的配对二维码入口](2026-12-31-remote-bridge-pair-account-row.md) 记录的 0.4.1-alpha.2 原生收口恢复（`order: 20`，宽栏由 `margin-inline-start: auto` 落到右端，窄栏由原生槽位居中）；两处入口并存的决策仍然成立。

两个组件共用 `usePairPanel` 与 `PairPanel`（基于官方无头 `Modal`，数据来自 `GET /remote-bridge/pair/token`），各自独立维护开关与取码状态，打开其中一处不会弹出另一处。改动只涉及客户端代码与样式；回环门控的 token 路由、协议 v1 线路接口与宿主半区保持不变，重新构建客户端 bundle 后刷新 GUI 即可加载该图标，无需重启 `dsh web`。

## Alternatives considered

只保留「设置 → 远程连接」一处配对入口被拥有者否决：每次给 iPhone 取码都要进设置页并找到扩展卡，步骤太多；侧栏底栏在任意页面都直接可见。

恢复已退役的 `dsh-remote-web-ui` 电话听筒图标面板被否决：该包已退役，浏览器扫码登录由官方 `@deepseek-ai/dsh-client-remote-connection` 承接，协议 v1 iOS 配对由 `dsh-remote-bridge` 承接，重新引入它会带回已退役的隧道/注册栈。恢复 `dsh-remote-bridge` 的侧栏触发器同时恢复了 0.4.30 之前位于底栏右端的图形（`QrIcon`）与落位规则（`a26ce5455`）。

删掉设置页配对卡、只留侧栏入口同样被否决：设置页带文字标签的按钮仍是可被发现、含义自明的入口，适合不熟悉图标的操作者。

## Consequences

操作者既可以在侧栏底栏图标一键打开配对二维码弹窗（宽栏下位于 action 行右端，窄栏下纵向堆叠），也可以在「设置 → 远程连接」点击带标签按钮打开。单元测试覆盖双槽位注册、宽栏/窄栏渲染、弹窗二维码载荷隔离以及右端/窄栏 CSS 规则。早期已退役插件的侧栏底栏布局背景见 [远程桌面底栏行](../architecture/2026-09-23-remote-desktop-foot-row.md)。
