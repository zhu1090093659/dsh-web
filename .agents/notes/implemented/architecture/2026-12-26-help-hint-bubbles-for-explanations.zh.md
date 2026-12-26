# Agent Note: HelpHint bubbles replace inline explanation paragraphs

Status: implemented

## Problem

插件家族设置卡共用一个字段渲染器，把每个字段的 `hint` 都画成标签与控件下方占满整行的 `<p>`。仅梁神一张卡就有十五段这样的文字，任务看板里多条字段说明长达三行；用户反馈截图里一屏只放得下八个字段，每个字段的标签和分割线之间夹着两三行灰色说明。自定义设置子面板（`SetupPanel`、`team/settings.tsx`、`AutoSettings.tsx`、`BrowserViewConfig`）与表单密集的界面（智能体小队与 Harness 表单、SSH 主机与密钥弹窗、技能新建与导入页、看板任务弹窗）也各自重复了这一模式。

插件 `Config` schema 本身并不是直接原因：`ctx.configForms` 只是数据与校验服务，没有任何已发布的 `dsh-client-ui-*` 包会把 schemastery `.description()` 元数据画到设置界面上。用户看到的段落全部来自我们自己的客户端卡片和表单，因此修复落在共享外壳与各包视图上。

## Decision

- **`HelpHint` 是共享说明触发组件。** 源文件位于 `shared/client/settings/HelpHint.tsx` 与 `help-hint.module.css`，由 `scripts/sync-shared.mjs` 同步到 `HELP_HINT_CONSUMERS` 的 16 个客户端包，落点为 `src/client/HelpHint.tsx` 和 `src/client/help-hint.module.css`（git-ignored 生成副本）。组件只导入 `react` 与 `react-dom`，因此能穿过客户端 bundle 纯度边界，不需要把官方 UI primitives 打进包。
- **触发器是一颗低调的内联 `?` 按钮。** 它渲染为 16px 圆形按钮，带 `1px` `--dsw-alias-border-l1` 边框、`--dsw-alias-label-tertiary` 颜色、`cursor: help` 与 `corner-shape: round`；悬停、键盘聚焦和展开状态把文字色提到 `--dsw-alias-label-primary` 并铺上 `--dsw-alias-interactive-bg-hover` 底色。按钮带 `data-help-hint=""` 和显式 `aria-label`（共享字段默认 `"? " + label`，可通过 `FieldProps.helpLabel` 或 `HelpHint` 的 `label` prop 覆盖）。
- **悬停与聚焦展开，点击钉住，Esc 关闭。** 指针进入包裹容器或气泡时展开气泡；指针离开时，除非处于钉住态或触发器仍持有焦点，否则关闭。点击切换 `pinned`，方便触屏和鼠标用户持续阅读。打开期间，文档监听器在外部 `pointerdown` 与 `Tab` 时关闭，在 `Escape` 时以 `preventDefault()` 加捕获阶段 `stopPropagation()` 关闭，保证关闭气泡绝不会连带关闭外层弹窗。打开期间滚动与窗口缩放会更新气泡位置。
- **气泡是挂载到 body 的阅读卡片样式 portal。** `createPortal` 把 `role="tooltip"` 的 `div` 挂到 `document.body`，`z-index: 1500`（高于家族 `1300` 与官方 `1000` 的弹窗层级），使用 `--dsw-alias-bg-base` 背景、`--dsw-alias-border-l2` 边框、10px 圆角、`--dsw-shadow-lv3` 阴影、`padding: 10px 12px`、12px/1.6 字号行高与 `white-space: pre-line`（`

` 分段）。它有 `pointer-events: auto`，指针可以移入气泡并选中文字。首选方向空间不足时在 `bottom` 与 `top` 之间翻转，左边缘对齐触发器左边缘并把 `left` 夹取在 `[8px, innerWidth - width - 8px]` 内，`maxWidth` 默认 300px（并以 `min(maxWidth, 100vw - 16px)` 受视口约束）。
- **触发器隔离自身事件且不放进交互祖先内。** 触发器的 `pointerdown`、`click`、`double-click` 都会 `stopPropagation()`，按 `?` 不会误触外层行或分组的展开折叠。`HelpHint` 始终作为 `<label>` / `<button>` 的兄弟节点放在 flex 容器里（`settings-card.module.css` 的 `.labelGroup` 或各包本地 flex 类），绝不放进 `<label>`、`<button>`、`<summary>` 或可折叠卡片的 `headerAction`（可折叠 `PluginSettingsCard` 的卡片头本身是一个 `<button>`）。
- **共享字段与外壳直接采用气泡。** `ValueField`、`BooleanField`、`ChoiceField` 与 `CardDefaultPresetField` 渲染 `FieldHeadLabel`（label 加 `content = hintTitle ?? hint` 的 `HelpHint`），只在 `invalid` 时输出 `<p className={css.invalid}>`。空 `hint` 字符串既不渲染 `?` 也不渲染 `<p>`（此前 `hint=""` 仍会产生一个空 `<p>` 行）。`PluginSettingsCard` 的 `settings-card.module.css` 中 `.field` 区域为 `"head control"`、`padding: 12px 0`，`.fieldWide` 为 `"head" "control"`，`.invalid` 放在第 2 行（`.fieldWide` 与 440px 容器查询放在第 3 行），正常字段下方不再留空网格轨道或行间距。布尔字段现在在 invalid 时也内联显示 `invalidLabel`。卡片头 `settings.description` 副标题与 `headerAction` 开关保持不变。

## Inline versus bubble boundary

- **收进 `HelpHint` 的内容：** 静态规则、格式提示、机制解释、设置项 hint、分组/副标题解释与统计口径脚注，覆盖家族设置卡与自定义设置表单（`AgentsSettingsCard`、`LiangShenSettingsCard` 自定义字段、看板设置卡与 `CardDefaultPresetField`、`github` `SetupPanel`、`ssh/settings-section.tsx`、`team/settings.tsx`、`session-archive` `AutoSettings`、`browser-view` `plugins.row.config`）以及非设置界面（看板弹窗与详情区块、智能体 `TeamForm`/`MemberForm`/`HarnessForm`/`team-live` 标题、SSH `HostFormDialog`/`KeysTab`/`ProjectsTab`、技能中心 `CreateTab`/`EditTab`/`ImportTab`/`SkillsTab`、收在原有按钮行内的 `PluginListToolbar` `thirdPartyOnly`、放在「提供方」标题旁的用量 `scopeNote` 与「鲸元券」标题旁说明、`TelemetryToggle` 描述）。共用同一锚点的成对说明（如 `subtitle`/`usedHint`、`defaultOff`/`basis`）把现有 locale 文案用 `\n\n` 拼进同一个气泡，不增加问号数量也不新增 locale 键。
- **继续保留在正文的内容：** 校验与提交错误（`invalid`、`formError`、`keyListError`、`nameRequired`）、加载/保存/连接/DNT/能力缺失等动态状态（带重试按钮的 `PredictionModelField` 目录覆盖状态、`TelemetryToggle` 的 `telemetry.dnt`、`unknownModel` 推理降级提示）、解释控件为何禁用或缺失的句子（`lockedHint`、禁用时的 `wrapperSettingsHint`、`hostMissing`、`effortNoLevels`、能力 `missing` 文本）、安全与权限风险提示（`forwardAgentHint`、`permissionPending`）、危险确认与范围警告（`deleteConfirm`、`irrecoverable`、`holdNote`、重启方案与警告、带 warning 色调的 `origin.missing`）、运行统计、数据内容（技能简介、商品简介）以及空面板里唯一的一句短引导。导航引导列表描述（右栏 guide 入口描述与下拉选项描述）也保留可见。
- **Locale 键与已有原生提示保持不变。** 直接复用现有 `locales.ts` 文案作为气泡正文，不新增、不删除、不改写任何键，因此 `zh`/`en`/`ru` 字典（含 `dsh-i18n` 俄语包）字节不变。徽标、按钮和控件上已有的原生 `title` 提示不重复包一层。

## Testing

- 单元测试在 `shared/tests/help-hint.spec.tsx` 直接覆盖 `HelpHint`（空内容、悬停开关、点击钉住/取消、外部指针与 Esc 关闭、捕获阶段 Esc 不冒泡给父级、键盘 focus/blur、左对齐与视口夹取、不触发父级点击），并在 `shared/tests/plugin-settings-card.spec.tsx` 覆盖共享字段集成。各包测试断言说明默认不在正文出现、点击后在 body portal 的 tooltip 中出现，同时错误、DNT 提示、禁用原因、能力缺失原因与公网地址警告仍在正文显示。
- 合并并构建后，在本地 `dev` 上运行了仓库门禁：`pnpm build`、`pnpm typecheck`、`pnpm test`（全部工作区测试套件通过，包含已把 `help-hint.module.css` 加入期望 `meta().stylesheets` 列表的 `shared/tests/client-bundle-stylesheets.spec.ts`）、`pnpm lint`、`pnpm test:standards`（所有改动测试文件零新增违规）、`pnpm test:scripts`（含 `sync-shared.mjs --check`）、`pnpm i18n:check`、`pnpm emoji:check`、`pnpm runtime-deps:check` 和 `pnpm aggregate:check` 退出码全为 0。
- 真机 Web GUI 验证在会话自开的 `http://127.0.0.1:8099` 标签页完成（视口 1280x873、默认浅色主题、主 checkout 执行 `pnpm build` 重编客户端 bundle 且未重启宿主）。合并前在同一梁神场景复现了反馈截图（`计划批准门禁` / `提示词预测` / `候选生成时机` / `历史会话参考` 标签 y 分别为 454 / 557 / 636 / 757）；重编后相邻行距缩到 57px 与 51px（原 103px 与 79px），同一裁剪框从显示 8 个字段提升到 10 个字段加下一卡片，任务看板「基础」子卡同一裁剪框从 8 行提升到 11 行。通过真实浏览器输入验证了点击钉住、Esc 只关气泡而设置面板保持打开、悬停展开与移开收起、数字框输入非法草稿 `abc` 时错误文本内联显示且 `aria-invalid` 置位并按 Esc 还原为 `0`（未持久化任何设置改动），以及在 `NewTaskModal` 内（弹窗边界 `left=361`、`right=919`）气泡落在 `left=420, right=740` 且 `document.elementFromPoint` 命中气泡自身、弹窗保持打开。验证结束后已关闭临时标签页和弹窗，未改动任何用户设置值。

## Alternatives considered

**使用官方 `Tooltip` 原语加 `openOnClick` 与 `IconQuestionOutlineRegular`（`@deepseek-ai/dsh-client-ui-primitives/client`）。** 对正文说明不采用：其气泡 CSS 为 `padding: 3px 7px`、`font-size: 13px`，适合短标签但放两三句中文显得局促；设置了 `pointer-events: none`（无法把鼠标移进气泡保持打开或选中文字）；`label` 只收字符串；依赖 jsdom 缺失的 `ResizeObserver`（且读取 `entries[0].borderBoxSize[0]`）。未在包级 `devDependencies` 声明它的包引用 `primitives/client` 时，Vitest 的 `DSH_DYNAMIC_CLIENT_ALIASES` 会解析到宿主符号链接下的 `src/client/index.ts`，而宿主树缺少传递依赖 `clsx`/`shiki`。

**使用官方 `SettingsValueField` 的 `help` 展开区。** 不采用：它是输入框下方的纯点击 `role="region"` 内联盒，展开会把下方行往下推且不支持悬停展开；`HelpHint` 用 portal 悬浮层同时支持悬停和点击且不挤占文档流。

**使用原生 `title` 属性或以触发器水平居中定位。** 原生 `title` 否决原因：Electron 壳不绘制它（`TagManagerModal` 已记录），触屏无法悬停，样式不可控。气泡以 16px 触发器水平居中曾在真机验证中被观察到：放在左侧 label 旁时，300px 宽气泡会向左探出弹窗内容列左边界；改为左边缘对齐触发器左边缘后气泡完整收在面板内。

**推广 `TagManagerModal` 的纯 CSS `.helpTip` 模式。** 该组件内部原样保留，但不推广到全仓：其非 portal 的 `position: absolute` 气泡会被卡片 `disclosure` 的 overflow 与可滚动弹窗裁剪，且 `:focus-within` 无法通过再次点击同一按钮收起。

## Consequences

- 全部 10 个共享卡消费包及已迁移的自定义设置表单中，普通字段行收敛为单行（宽分段为标签加整宽分段条），消除了空 `<p>` 行并恢复纵向密度，同时说明文字一字未丢。
- 新增或修改静态提示应使用 `HelpHint`，不再新加内联 hint 段落；状态、错误与安全文案必须保留在正文；该规则已写入 `packages/AGENTS.md`。
- 16 个消费包各自多出同步副本 `HelpHint.tsx` 与 `help-hint.module.css`（共 32 份 git-ignored 副本，`scripts/sync-shared.test.mjs` 计数已同步更新），`dsh-market` 因共享卡片引用图把 `help-hint.module.css` 注册进自身 bundle 样式表元数据。`HELP_HINT_CONSUMERS` 有意小于全部 19 个含 `src/client` 的包：`dsh-i18n` 与 `dsh-web-all` 没有 `react-dom`，`dsh-diagrams` 没有 CSS 模块声明，这三者都不渲染提示文字。
- 本记录补充[家族设置卡的身份标记与单行文案](../feature/2026-10-01-family-settings-cards-identity-marks-and-copy.md)与[家族设置字段样式与分段控件](../feature/2026-12-26-settings-card-field-chrome-and-segment-pills.md)，仅替代它们的内联提示位置与 `hintTitle` 原生 `title` 事实；图标、卡头副标题、覆盖元信息与分段控件决策保持不变。
