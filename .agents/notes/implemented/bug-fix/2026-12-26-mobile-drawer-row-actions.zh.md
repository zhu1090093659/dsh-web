# Agent Note: Mobile drawer dismiss for row actions and popup surfaces

Status: implemented

## Problem

`dsh-web-all` compat 层在壳 `frame` 上安装 `installMobileSidebarDismiss`（`packages/dsh-web-all/src/client/index.ts`），用于在窄视口（`(max-width: 767.98px)`、无 `data-windows-titlebar`、无 `data-mobile-nav`）下收起移动抽屉。两条点击路径会在本应原地操作时误收抽屉或吞掉输入：

1. **会话行操作会收起抽屉并销毁刚打开的菜单。** #1716 豁免了 `projectRow` 的 `rowActions`（末尾新建会话按钮除外），但 `sessionRow` 的 `rowActions` 仍落入会话选中分支并排入 `requestAnimationFrame(() => toggle?.click())`。第一方 `ContextMenuButton`（`ui-context-menu` `Button.tsx`）只在冒泡阶段的 React 事件里 `stopPropagation`，而 compat 监听挂在 `frame` 的原生捕获阶段 `click`；下一帧 `ui-layout` `AppFrame` 给收起的 `sidebarCol` 加上 `inert`，「⋯」菜单或快捷操作结果因此一闪而过。
2. **`frame` 内的菜单与对话框被当成抽屉外部底层点击。** 渲染在 `frame` 内部、`sidebar` 之外的非 portal `role="menu"`、`[data-menu-popup]` 或 `role="dialog"`（例如 `data-shell-overlay` 或内联 `Menu` 弹层）会命中 `!sidebar.contains(target)` 分支；该分支调用 `event.preventDefault()`、`event.stopPropagation()` 并收起抽屉，把操作者点击的控件一并取消。

## Decision

保留 `installMobileSidebarDismiss` 作为挂在 `frame` 上的捕获阶段 `click` 监听（它在真正的外部点击时收起抽屉且不激活下层会话区，同时官方 `data-sidebar-mask` 与 CSS `::after` 遮罩保持原有层级契约），并收窄触发收起的范围，使只有导航与真实外部点击会关闭抽屉：

- **菜单与对话框表面绝不触发抽屉收起。** 在 `data-mobile-nav` 守卫之后、外部点击分支之前，`target.closest('[role="menu"], [role="dialog"], [data-menu-popup]')` 命中即直接返回，不取消事件也不收起抽屉。portal 到 `document.body` 的菜单和模态框在原生 DOM 传播路径上本来就位于 `frame` 之外，不会到达该监听；此守卫同时覆盖 `frame` 内的内联弹层与覆盖层对话框。
- **会话行 `rowActions` 保持展开，行标签点击才收起。** 当 `target.closest('[class*="sessionRow"]')` 命中时，落在 `target.closest('[class*="rowActions"]')` 内的点击立即返回。第一方 `Rows.tsx` 把 `contextMenu.button` 的「⋯」触发器和 `sidebar.workspaces.session.row.action` 插槽（置顶、归档）放在这一条里，它们都不会打开会话；点击 `rowActions` 之外的标题或状态区仍在下一帧收起抽屉。
- **分组行 `rowActions` 只在末尾非菜单按钮上收起。** `projectRow` 中 `rowActions` 之外的点击继续提前返回，因为它们原地切换 `aria-expanded`。在 `rowActions` 内，只有当 `button = target.closest('button')` 等于 `actions.querySelectorAll('button')` 的最后一个按钮且 `!button.hasAttribute('data-context-menu-trigger')` 时才排入收起。`ui-workspace` 的 `Rows.tsx` 中真实工作区渲染 `[⋯, +]`，「未分组」桶（`workspaceMenuTarget === undefined`）只渲染 `[+]`；用 `data-context-menu-trigger` 而非按钮数量判断，能让两种形态的 `+` 都收起抽屉，同时单个「⋯」绝不误收。
- **所有视口与壳层准入守卫保持不变。** 处理器仍然跳过 `data-windows-titlebar` 与不匹配 `matchMedia('(max-width: 767.98px)')` 的窗口，对 `data-mobile-nav`（`dsh-web-mobile`）让位，忽略 `sidebar-toggle` 按钮本身，在侧栏内部路径要求命中 `data-dsh-part="sidebar-entry"` 或 `role="treeitem"`，并在动画帧回调里点击 `toggle` 前检查 `!frame.hasAttribute('data-sidebar-collapsed')`。

## Testing

`packages/dsh-web-all/tests/responsive-contract.spec.ts` 包含 `operator using session or group row actions keeps the mobile drawer open until navigation` 与 `operator clicking menu or dialog surfaces does not trigger outside-drawer dismissal` 两个用例，采用第一方 DOM 结构（`div[role="treeitem"]` 行、带 `<svg>` 子节点的 `data-context-menu-trigger` 按钮、`rowQuickActions` 快捷按钮、单个 `+` 与单个「⋯」分组，以及 `frame` 内 `[data-shell-overlay]` 对话框）。临时把 `src/client/index.ts` 回退到 `HEAD` 并保留新测试时，两个新用例均失败（`2 failed / 22 passed`，「⋯」触发抽屉收起、`frame` 内对话框点击被 `defaultPrevented`）；恢复修复后包测试 73/73 通过，`tsgo --noEmit` 与 `tsdown` 构建均通过。

在 `http://127.0.0.1:3080` 真实 Web GUI 上完成验证（`web` profile 通过 `link:` 挂载本仓库 `packages/dsh-web-all`，已确认服务端下发的 bundle 含新守卫；真实 Chromium 用浏览器工具驱动，CDP `Emulation.setDeviceMetricsOverride` 390×844 触摸仿真在同一条持久 CDP WebSocket 上保持连接以免被 Chromium 重置）：通过 `shell.leading` 打开抽屉后点击可见会话行的「⋯」，得到 `drawerOpen: true`、位于 `frame` 之外的 `role="menu"` 菜单 `menuCount: 1` 且侧栏非 inert；按 `Escape` 只关闭菜单（`menuCount: 0`）且 `drawerOpen: true`；点击分组标签后 `drawerOpen: true`；点击外部 `[data-sidebar-mask]` 后抽屉收起（`drawerOpen: false`）。验证结束后已清除仿真覆盖并关闭临时标签页。

## Alternatives considered

- **把 `installMobileSidebarDismiss` 改成 no-op。** 否决，因为会话行选中收起与点外部收起仍依赖它；整体移除只是本地诊断时的临时规避手段，代价是失去单手收起抽屉能力。
- **原样采用 `chendaohao/dsh-web` 提交 `fcc45d876`（含其对 `projectRow` `rowActions` 的 `buttons.length < 2` 判断）。** 否决其中的按钮数量判断：「未分组」桶只有新建会话 `+` 一个按钮，`buttons.length < 2` 会让点击该 `+` 不再收起抽屉，违背「导航收起」契约。改为检查最后一个按钮的 `button.hasAttribute('data-context-menu-trigger')` 可同时正确处理 `[⋯, +]`、`[+]` 与 `[⋯]`，不产生该回归。
- **在 `sessionRow` 内只豁免 `data-context-menu-trigger`。** 否决，因为 `sessionRow` 的 `rowActions` 还渲染 `sidebar.workspaces.session.row.action` 快捷按钮（置顶、归档），`Rows.tsx` 会阻止其冒泡打开行、原地生效；对它们收起抽屉会导致每次置顶或归档都关闭抽屉。
- **把外部点击监听挂到 `document` 以便显式豁免 portal 菜单。** 否决，属于不必要的全局扩大：portal 到 `body` 的菜单与模态框本就在 `frame` 外派发事件，扩到 `document` 只会增加全局捕获开销并带来拦截非侧栏表面的风险。

## Consequences

在无 `data-mobile-nav` 且无 `data-windows-titlebar` 的窄视口下，点击会话行的「⋯」菜单触发器、快捷操作按钮、分组标签或弹窗表面都会保持抽屉展开；点击会话行标签、分组的新建会话 `+`（包括「未分组」单个 `+` 按钮）、`sidebar-entry` 或抽屉外部区域仍会收起抽屉。

该规则依赖第一方 `ui-workspace` 的类名子串（`sessionRow`、`projectRow`、`rowActions`，与 `responsive-contract.spec.ts` 既有约定一致）以及 `ui-context-menu` / `Menu` 的契约属性 `data-context-menu-trigger`、`data-menu-popup` 和 ARIA 角色 `menu` / `dialog`。移动抽屉收起这一复发缺陷家族的后续修复更新本笔记，不再按单个 issue 另建笔记。

本次只改动 `packages/dsh-web-all/src/client/`，通过 `link:` 挂载 `@linxin666/dsh-web-all` 的 profile 刷新浏览器页面即可加载重编后的客户端 bundle，运行中的 `dsh web` 宿主无需为此重启。
