# Agent Note: SSH 侧栏设备菜单布局与交互优化

Status: implemented

## Problem

`dsh-ssh` 的侧栏设备选择器同时存在触发器挤压和自定义 body portal 菜单与侧栏几何冲突两类问题。在 `.newSessionRow` 中，触发器把自己限制在 120px 宽，内部主标签设 `flex: 1`（`flex-basis: 0`），与不可收缩的「N 台远程」计数小字并列后只分到约 11px，导致「全部设备」只渲染一个「全」字挨着「2 台远程」。触发器还写死 32px 高，旁边的新会话按钮却是 38px 高。

展开后的下拉菜单以 `rect.left`（侧栏中段的触发器左缘）为左边界铺开 272px，向右越过侧栏右边界约 144px 伸进主会话区；`max-height` 硬上限 460px，而 7 台远程设备加范围与操作行实测高 476px，导致即使在 800px 高视口里「管理 SSH 设备」也被截在滚动条上方。选中远程行会在图钉按钮旁紧挨一个尾部勾选图标，已固定图钉用深黑实心图标加常驻灰底方块显得过重；未同步设备与离线预期的灰点含义含糊，而离线本身反而用错误红；同时「全部设备」标签掩盖了「全部」只聚合已固定（`enabled`）远程设备加本机的事实。

## Decision

触发器保留 [2026-12-18-ssh-sidebar-device-row-and-local-metadata](2026-12-18-ssh-sidebar-device-row-and-local-metadata.md) 确立的 Fragment 同级布局，只显示一个主范围标签：「全部设备」配服务器图标（任一设备同步中时额外带琥珀色呼吸点）、「本机」配显示器图标，或所选远程设备别名配状态点。触发器去掉计数与同步小字，`.triggerLabel` 改为 `flex: 0 1 auto`，自然最大宽度 136px，用 `height: auto; align-self: stretch` 与新会话按钮等高，并加 1px `--dsw-alias-border-l2` 细边框与 `--dsw-radius-md` 圆角，与相邻按钮成对呈现。只有键盘触发的选择（`event.detail === 0`）显式把焦点交还触发器；鼠标点击不留下程序焦点环，footer 操作交给官方 `Menu` 自身的焦点归还。

`SidebarDeviceAction` 使用 `@deepseek-ai/dsh-client-ui-primitives/client` 的官方 `Menu`，开启 `portal`、`dense`、`anchorRef={triggerRef}` 和 `selection="fill"`。`Menu` 外层 `className`（`.menuAnchorHost`）设 `display: contents`，让触发器 `<button>` 仍是 `.newSessionRow` 的 flex 子项，而 `anchorRef` 保证 CSS 锚点定位落在真实按钮盒模型上而不是 `display: contents` 的 `<span>` 上。菜单卡片使用 `.sidebarMenuCard.sidebarMenuCard`，并在打开期间由 `useLayoutEffect` 在 `document.body` 上维护四个 CSS 变量（`--ssh-sidebar-menu-left`、`--ssh-sidebar-menu-width`、`--ssh-sidebar-menu-top`、`--ssh-sidebar-menu-max-height`），在窗口 resize 和行 `ResizeObserver` 时重算、关闭时移除：`computeSidebarMenuFrame` 将 `left` 和 `width` 对齐到 `.newSessionRow` 矩形并收在 `[data-pane="sidebar"]` 与视口边距内（仅当侧栏可用宽度不足 200px 时回退到视口约束宽度），`max-height` 为 `window.innerHeight - top - 12`，配合 `bottom: auto` 和 `position-try-fallbacks: none`。尺寸属性内绝不调用 `anchor()`，因为 CSS Anchor Positioning 只允许 `anchor()` 用于 inset 属性。由此菜单始终紧贴触发器下方、收在侧栏与视口内，且绝不覆盖触发器本身。

所有范围选项在 `Menu` 的滚动 viewport 内以带 `aria-checked` 的 `role="menuitemradio"` 渲染，并包在有标签的 `role="group"` 容器中，让读屏器能播报底色选中无法表达的 radio 选中态。选中只用整行底色填充（`--dsw-alias-interactive-bg-hover`，与官方 `selectedFill` 一致），不放尾部勾选图标。「远程 SSH 设备」分组标题左侧写名称、右侧在图钉正上方写「聚合」列标；已固定图钉用 `--dsw-alias-state-business-primary` 强调色的 `IconPinFillRegular`，去掉常驻灰底方块，未固定图钉用三级文字色空心图标。图钉按钮与 `menuitemradio` 主按钮是兄弟节点，带 `aria-pressed`，点击保持菜单打开且不触发范围选择。状态点区分在线（绿）、同步中（琥珀呼吸）、待同步/未同步（空心圆环）、离线（实灰）和异常（红）；这些非正常状态的行尾小字直接显示「同步中…」「离线」「异常」而不是 IP，空闲/在线行保留 `dev.host`，完整 `alias · host · status` 放在 `title`。

「刷新远程项目」「添加远程项目」（有主机时）和「管理 SSH 设备」作为 `footer` `MenuEntry` 传入，由 `Menu` 钉在滚动 viewport 之外并加分隔线；同步中刷新图标旋转并遵守 `prefers-reduced-motion`。`HeroDeviceOption` 保留原来自定义 portal 与 `computeMenuPosition` 辅助函数，只共享 `statusDotClass` 和 `.triggerLabel` 的改进。`wide` 变为 false 会关闭菜单并卸载 `Menu`；侧栏面板在菜单打开期间被隐藏或置 `inert` 时，`Menu` 自带的隐藏锚点观察器也会关闭菜单。

## Alternatives considered

保留自定义 `createPortal` 只放宽 `max-height` 上限的方案被否决：固定 `top`/`left` 计算仍会越出侧栏，重复实现 `Menu` 已有的外部关闭和键盘处理，而且不自定义 flex 包装就无法固定底部操作；单纯给 `computeMenuPosition` 换成侧栏宽度也解决不了原生材质、键盘遍历与焦点归还的一致性。

把范围和远程设备作为 `Menu` `items` 数据行配尾部勾选渲染的方案被否决：远程行需要旁边的图钉 `<button>`（嵌进 `Menu` 行标签内会形成 button 套 button 的非法 HTML），尾部勾选与图钉互相挤压，而且 `selection="fill"` 的 `Menu` 数据行不会输出 `aria-checked`。改用自定义 `children` 配 `role="menuitemradio"`、底部操作走官方 `footer` 数据项，兼顾合法按钮结构、完整 ARIA 状态与原生 footer 行为。

依赖 `Menu` 默认 `position-try-fallbacks` 和在 CSS `max-height` 中写 `anchor(bottom)` 的做法经真实 Chromium 实测后否决：列表长或视口矮时 `position-try` 会把菜单回退到 `top: 12px` 盖住触发器，而 `max-height` 里的 `anchor()` 在计算值阶段非法（解析为 `none`），因为 `anchor()` 只允许用于 inset 属性。

在触发器保留「2 台远程」计数徽章的方案被否决：触发器宽度不足以让标签、计数和箭头同时清晰呈现，而菜单内图钉列标与强调色图钉已能直接说明聚合关系，无需在关闭态再放一个竞争注意力的小字。

## Consequences

在真实宿主（`http://127.0.0.1:8099`，1280x800 视口）实测：「全部设备」标签可用宽 52px 对内容宽 52px（零截断），触发器与新会话按钮同为 38px 高且右缘对齐（x=12..268，处于 280px 宽侧栏内），菜单卡片位于 x=12..268 触发器正下方，不触碰主会话区。模拟 27 台设备时菜单固定在 y=108..788（`max-height` 680px），内部 viewport 独立滚动（`clientHeight` 575、`scrollHeight` 918），三个底部操作完整钉在 y=784 以上；1024x480 矮视口下菜单固定在 y=108..468，底部操作完整落在 y=370..464。鼠标点选不残留蓝色焦点环，`dsh-ssh:selected-device` 按预期持久化。

侧栏菜单继承外壳的半透明 `MenuSurface` 材质：在 Linux 无头探针中其背景模糊会淡淡透出底下文字，与外壳自带「更多」菜单表现一致，属于原生皮肤行为而非本插件另加的覆盖。

## Testing

`packages/dsh-ssh/tests/remote-projects-ui.spec.tsx` 覆盖无远程计数小字的干净触发器标签、经 `display: contents` 锚点宿主保持同级布局、点图钉保持菜单打开并更新 `aria-pressed`、选中项后关闭菜单并归还焦点、跨标准/窄/超窄/移动端几何的 `computeSidebarMenuFrame` 纯函数用例、离线与待同步状态文案区分、不含勾选 SVG 的纯图钉右缘远程行、原生 footer 菜单项、ArrowDown/Escape 键盘遍历与焦点归还、底部触发强制同步、关闭时清理 body CSS 变量，以及触发器在「全部设备」与「本机」间切换标签。

后续相关验证：[2026-12-21-ssh-css-cdp-geometry-property-scenes](../testing/2026-12-21-ssh-css-cdp-geometry-property-scenes.zh.md) 补充了菜单 frame 视口收束等 CDP 视口几何属性场景。
