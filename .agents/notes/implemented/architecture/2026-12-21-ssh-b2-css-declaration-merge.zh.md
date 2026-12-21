# Agent Note: B2 同声明 CSS 规则合并与计算样式/像素级等价验证

Status: implemented

## Problem

`remote-projects.module.css` 中存在 14 组（同一媒体查询语境下）声明体完全相同的规则，分散在相隔数百行的位置。合并 selector 列表可以在不改变行为的前提下减少 CSS 行数，但盲目合并有级联顺序回归风险：被移动的选择器跨过中间规则会改变两者同时命中同一元素时的层叠先后；本仓此前也发生过清理删掉 `css['diff_' + kind]` 动态拼接引用的 `.diff_*` 规则导致 diff 颜色失效的事故。

## Decision

从「相同媒体上下文 + 相同声明体」组内按有序对生成候选（把源块的 selector 合并进目标块原位置的 selector 列表、只删源块；selector 拼接不把 `:not(...)` 内部逗号拆散，并清理被删空的 `@media` 壳），贪心逐个实测只保留**零差异**的合并，最终采纳 8 组互不重叠的合并。每个候选都必须通过 62,405 个 DOM 元素（310 个 CSS 类的全量类对组合，加 500 个随机嵌套父类父节点各 25 个随机子类子节点，叠加 `data-error`/`data-status`/`data-dsh-ssh-remote-projects-host` 属性与同特异性的 `:hover`/`:focus`/`:focus-visible`/`:focus-within` 模拟属性）在两种媒体配置（桌面 `hover: hover` + 正常动效、触屏 `hover: none` + `reduce`）下全部 `getComputedStyle` 字符串精确相等（0 差异）；最终累计结果再用未替换伪类的真实选择器复测同样为 0 差异。被采纳的合并涉及：reduced-motion 下的 `.imageSpinner` 并入 `.spinIcon`、hover 下 `.sessionResting` 与 `.sessionActions` 并入 workspace 对应 hover 规则、hover 背景组并入 `.menuOptionSelected` 组、`.deviceRowMain:focus-visible` 并入 `.menuOption:focus-visible`、`.menuAnchorHost.menuAnchorHost` 并入 host/`.workspaceList` 的 `display: contents` 组、`@media (hover: none)` 下 `.sessionQuickActions .sessionIconBtn` 并入 `.sessionTime`、进行中 todo 图标颜色并入 `.diff_hunk`。

未通过 0 差异测试的候选（包括把 `.diff_del` 等颜色跨 2000 行并入远处规则、G4 前插方向、G11 与部分 G8/G12 方向等在 Chrome 实测中产生 1~1600 个计算样式差异）一律放弃保留原样。

## Testing

三层硬验证全部通过：（1）`lightningcss`（`pattern: '[hash]_[local]'`、`minify: true`）前后 `exports` 键集合（311 个键）与哈希类名 **100% 相同**，`dsh-ssh` 构建产物 `lib/client.js` 中 `diff_add` 键仍在；（2）62,405 个元素的全部 83 个样式表声明属性计算样式在两种媒体配置下累计合并结果与基线 **0 差异**；（3）按 R6 视觉门用 headless Chrome CDP 在完全相同视口与媒体特性下截取 Before/After 截图（在公共测试样式里加 `animation: none !important; transition: none !important` 消除旋转 spinner 与过渡的时间抖动；桌面行用 `CSS.forcePseudoState` 强制 `:hover`、焦点目标强制 `focus-visible`），三张 Before/After 全部**像素级逐字节一致（SHA-256 相同）**并已同批 `read_image` 人工审阅确认展示内容正常：

- 桌面浅色（`1280x860`、`hover: hover`）：SHA-256 `fd523a22070f7368791bf29fefd8bb26c423ceea334976efe9980bbd02a30fd2`（前后均为 43,827 字节）。
- 桌面暗色（`1280x860`、`prefers-color-scheme: dark`、强制 `focus-visible`）：SHA-256 `bc6a6b5c57167b63594ec9ceccc273bd2b4cd69fab9510df323c3a63c6aff4e6`（前后均为 44,390 字节）。
- 移动端触屏减少动态（`390x844`、`mobile: true`、`hover: none`、`prefers-reduced-motion: reduce`）：SHA-256 `59b6490ef2f0174015778bb1958c92e6d5a1329e431f0e461ec9ec56c6a6292b`（前后均为 14,707 字节）。

既有 `remote-projects-ui.spec.tsx`（含第一批补的 diff span 非空类名断言）、`remote-session-actions-client.spec.tsx` 与 `locales-runtime.spec.ts` 通过；所有 headless Chrome 进程、临时 profile 均已在会话内回收。

## Alternatives considered

不做计算样式门禁直接合并全部 14 组（约可省 73 行）被否决：像把 `.diff_del`/`deviceRowMetaError` 跨 2000 行合并的候选在真实 Chrome 实测会产生数百个计算样式差异。

只用纯属性族静态不相交判据来决定合并过于保守（0 组能过），因为 `display`/`background` 规则几乎插在任意两条规则之间，哪怕选择器基本不会命中同一元素。

## Consequences

`remote-projects.module.css` 净减 43 行，在所测场景下计算样式与像素完全一致，CSS Modules 导出映射完全不变。`css['diff_' + kind]` 等动态拼接类名仍然指向同名本地类（其规则仍在，只是部分 selector 共享声明块）。改动在浏览器 bundle 中，重新构建客户端 bundle 并刷新页面后生效，与远端无关。动态 CSS 键保护规则见 `packages/dsh-ssh/AGENTS.md`。
