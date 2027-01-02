# Agent Note: 去掉插件 DOM 适配层对宿主哈希类名的依赖

Status: implemented

## Problem

仍有多个插件靠 CSS Module 类名片段定位官方宿主 DOM：`dsh-web-all` 用 `[class*="sidebarCol"]` / `centerCol` / `detailsCol` / `rightbarCol` 打 `data-pane` 与 `data-dsh-frame`，并用 `[class*="sessionRow"]` / `projectRow` / `rowActions` 判断移动抽屉关闭；`dsh-ssh` 匹配 `_sessionRow`、`_projectRow`、`_title`、`_projectText`、`_primary`、`_thumbnail` 与 `_remove`；`dsh-agents` 扫描 `span[class*="triggerLabel"]` 与 `closest('[class*="row"]')`，还带着已失效的 `span[class*="triggerEffort"]` 规则；`dsh-session-id` 命中 `[class*='footerActions']`。宿主换样式或 SDK 升级只要改哈希类名，面板打标、行元数据、Hero 提交与镜像标签覆盖就会静默失效。本篇补充 [侧栏账户行上的配对二维码入口](2026-12-31-remote-bridge-pair-account-row.md)、[移动抽屉对行操作与弹层的关闭处理](2026-12-26-mobile-drawer-row-actions.md)、[SSH 侧栏设备行与本机元数据](2026-12-18-ssh-sidebar-device-row-and-local-metadata.md)、[agents 原生模型选择器](../feature/2026-12-20-agents-native-model-selector.md) 与 [用量侧栏底卡](../feature/2026-09-23-usage-sidebar-foot-card.md)。

## Decision

这些路径的运行时宿主查找全部改用稳定的 `data-slot`、`data-*`、role 或结构钩子，并由各包测试钉住宿主契约：

- **web-all。** 面板列改由 `[data-slot="sidebar"]`、`[data-slot="main"]`（向上两级到中列）与 `[data-rightbar-col]` 推出，frame 取侧栏列的父元素；移动抽屉行改由 `[data-row-key^="session:"]` / `[data-row-key^="workspace:"]` 识别，末尾带按钮的子节点作为操作区。`tests/host-layout-contract.spec.ts` 钉住官方槽位渲染、行 key、`data-rightbar-col` 与右键菜单标记，并断言 compat 源码不含 `class*=`。
- **dsh-ssh。** 本机会话与工作区元数据锚定 `[data-row-key^="..."][role="treeitem"]`；会话标题优先按快照 `displayTitle` 匹配，重命名态回落第二个直接子节点；工作区设备标签插在末尾操作区之前。Hero 提交把 `[data-composer-card]` 内最后一个按钮当作主操作，草稿附件预览是按钮包裹的 blob/data 图片，移除附件点同级 remove 按钮。`tests/host-seat-contract.spec.ts` 钉住官方 Rows/InputBar/ComposerAttachments 结构，并断言源码不再匹配旧类名片段。
- **dsh-agents。** 镜像标签覆盖通过自己的 `[data-dsh-part="mirror-model-label"]` 标记（位于 `[data-slot="conversation.input.model.label"]` 内）找到宿主触发标签 span，宽度边界取 `[data-composer-card]`，并给宿主纯文字说明 span 打上 `data-dsh-agents-mirror-caption`，样式表按属性隐藏，不用 `:has` 也不用类名；这替换了失效的 `triggerEffort` 规则并把 CSS 选择器卫生基线清零。`tests/host-model-label-contract.spec.ts` 钉住原生标签槽位、菜单触发器与 composer card。
- **dsh-session-id。** 窄栏底栏堆叠改为 `[data-slot="sidebar.footer.action"]:has([data-dsh-plugin='session-id'][data-wide='rail'])` 配 `display: flex !important` 覆盖渲染器的内联 `display: contents`，取代 `[class*='footerActions']`。
- **dsh-usage。** `tests/foot-card-host-contract.spec.ts` 钉住 `sidebar.settings` 槽位声明、槽位包装渲染以及 `foot-card-mount.tsx` 使用的 `data-slot` 锚点，并断言挂载源码不含 `class*=`。

## Alternatives considered

保留哈希类名片段被否决：它把每个适配层绑到 CSS Module 哈希输出而不是渲染器的 `data-slot` 契约，宿主换样式或 SDK 升级就会静默移位或失效，且没有会红的检查。

把 ssh 本机行元数据迁进原生 `sidebar.session.row.trailing` 槽位被否决：该槽位渲染在行尾 resting 区，而本机与远程行当前都把元数据放在标题之后行内；结构锚点保留现有落位。

用结构 `:has()` 选择器隐藏 agents 的 effort 说明被否决：它会在 CSS 卫生基线里继续留一条 `has-outside-subject` 发现（祖先链失效开销）。`data-dsh-agents-mirror-caption` 标记同时去掉类名依赖与 `:has` 发现。

## Consequences

- 这些运行时宿主查找不再依赖 CSS Module 类名；包源码中剩下的 `[class*=` 只有 `dsh-diagrams` 已接受的、与哈希无关的 `_infostring` / `_language` 回退（主路径走原生 fence 槽位）。
- 宿主契约测试读取已安装官方包源码；SDK cohort 升级一旦移动槽位、属性、行顺序或按钮顺序，`pnpm test` 会失败，迫使发布前先复核适配器。
- 包测试夹具改由稳定钩子构建；`scripts/css-selector-hygiene.test.mjs` 的 `BASELINE_FINDINGS` 为空，移动抽屉笔记中的选择器事实同步改为 `data-row-key` 形式。
