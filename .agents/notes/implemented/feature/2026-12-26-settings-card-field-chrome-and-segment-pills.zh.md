# Agent Note: Family settings field chrome and segment pills

Status: implemented

## Problem

插件家族的设置卡共用 `shared/client/settings/PluginSettingsCard.tsx` 与 `settings-card.module.css`，梁神设置卡把共享外壳积累的问题一次暴露了出来。四个缺陷让面板读起来像一张未排版的表单。

第一，`.field` 是两列网格，提示文字落在控件旁左列（`"head control" / "hint control"`），提示被压成窄行宽，而标签列固定 `flex: 1`、把覆盖元信息（`已修改` / `恢复默认`）推到离它所描述的选项名很远的位置。第二，覆盖徽标是灰色胶囊（`bg-module-platform`、11px），看着像状态 chip，重置操作则是不带样式的 12px 文本。第三，`.segmentGroup` 用低透明度墨色底轨与 `--dsw-alias-bg-overlay` 滑块，在默认浅色主题下后者与底轨对比过低，选中项几乎没有抬升感；底轨还允许换行，四项的「候选生成时机」于是在右侧 50% 列里折成两行，把提示也一并推下去。第四，模型下拉被限制在 220px 且截断时没有 tooltip，`K3.2 Flash (kimi-code/k3.2-flash)` 在箭头处截断且无法读到完整路由。

## Decision

- **提示收进标签旁的 HelpHint（替代本条原先提示占满整行的决策）。** 依据 [HelpHint 气泡取代内联说明段落](../architecture/2026-12-26-help-hint-bubbles-for-explanations.md)，`.field` 使用 `grid-template-columns: minmax(0, 1fr) auto` 与 `grid-template-areas: "head control"`，`column-gap: 20px`、`row-gap: 6px`、`padding: 12px 0`。标签与控件保持同一居中行，提示文字由标签旁的 `HelpHint` 承载；只有校验错误 `.invalid` 占第 2 行。
- **覆盖元信息紧贴标签。** `.head` 是可换行 flex 行（`gap: 4px 10px`），`.label` 取 `flex: 0 1 auto`、字重 500、行高 20px，`.badges` 取 `flex: none`。徽标去掉灰色胶囊底，按 12px 次级文本渲染；`.reset` 是 12px 次级文本链接，悬停时加下划线。`已修改 恢复默认` 从此读作挂在选项名旁的元信息，而不是另一个 chip。
- **分段控件采用官方 `SegmentedControl` 的视觉语言。** `.segmentGroup` 使用 `background: var(--dsw-alias-interactive-bg-hover, ...)`、圆角 10px、内边距 3px、`corner-shape: round`，且不换行。`.segment` 为 13px/500、行高 20px，只做颜色过渡；激活滑块使用 `--dsw-alias-bg-layer-1` 与 `--dsw-elevation-soft`。在 `body[data-ds-dark-theme]` 下，滑块改用 `color-mix(in srgb, var(--dsw-alias-label-primary) 20%, var(--dsw-alias-bg-layer-2))` 加细描边，因为白色层级 token 在暗色表面上与底轨同值。
- **宽分段集合在标签下整行铺开。** `PluginSettingsCard.tsx` 中的 `shouldStackSegmentOptions` 在选项数超过 3 或显示宽度单位合计超过 24（CJK 字符记 2 单位）时返回 `true`。`BooleanField` 与 `ChoiceField` 加上 `css.fieldWide`，把该行切为 `"head" "control"`，控件拉伸至 100%，`.segmentGroup` 变成整宽 `flex` 行，每个 `.segment` 可伸展（`flex: 1 1 auto; padding: 3px 10px`）。`SegmentField` 与 `ChoiceField` 另接受可选 `groupClassName` 透传给 `SegmentGroup`（默认 `undefined`，其他消费方完全不变），让特定五选项字段能在窄容器下于整宽轨道内按整颗按钮换行，而不改动共享的 `flex-wrap: nowrap` 默认规则。三个短选项（`继承` / `开` / `关`）保持紧凑右列布局；梁神的时机集合（含 `子 Agent 全完成` 与 `Agent 与后台全完成` 共五项）成为一条整宽轨道，桌面宽度保持不换行，轨道过窄时经 `prediction-settings.module.css` 本地按整项换行，并由 `SegmentGroup` 的 x/y 滑块测量跟随激活行。
- **控件宽度按用途取尺寸。** 下拉控件改为 248px（原 220px），自定义 listbox 触发器与梁神模型下拉都带完整标签的 `title`，路由截断时仍可发现。纯数字 `ValueField`（传 `numeric` 且无 `range`）加 `css.inputNumeric` 取 140px；带滑杆与文本输入保持 220px。在 `@container settings-card (max-width: 440px)` 下整行切为 `head / control`，所有控件拉伸，分段填满可用宽度。
- **梁神设置卡的具体项。** `PredictionModelField` 给原生下拉设置 `title` 为当前路由（为空时为继承标签），把静态 `props.hint` 放进标签旁 `HelpHint`，只在目录状态覆盖、重试按钮或校验错误时输出正文 `<p>`；空闲收回步数字段传入 `numeric`。
- **测试与证据。** `shared/tests/plugin-settings-card.spec.tsx` 覆盖宽/短分段布局与 `shouldStackSegmentOptions` 边界、数字输入宽度类选择且不影响带滑杆字段、下拉触发器 `title`。`packages/dsh-liangshen/tests/settings-card.spec.tsx` 覆盖五项时机行使用 `fieldWide` 并携带本地 `groupClassName`、布尔行保持紧凑、已存路由暴露为下拉 `title`。渲染证据：构建包后在真实 GUI `http://127.0.0.1:8099` 截取桌面 1280x873 明暗两套、620px 窗口及 380px 卡片宽度（触发 440px 容器查询）。

## Alternatives considered

**保留两列提示但把卡片加宽。** 否决：卡片宽度由设置弹窗决定，即使 525px 的正文里提示仍是窄列；把提示移到行下方可以在不改弹窗的前提下恢复自然行宽。

**保留灰色覆盖胶囊、只调淡颜色。** 否决：胶囊让每个被覆盖的行看着都带状态 chip，而梁神卡里所有行都是覆盖值，胶囊纯属噪音；胶囊的位置只用于说明哪些行不同于部署默认值，次级纯文本已足够。

**允许四项分段在右列内换行。** 否决：换行把单个控件裂成两行且宽度参差、把行高也抬上去；整宽轨道把四个选项放在一行，并让滑块几何保持算术可算。

**直接复用官方 `SegmentedControl` 组件。** 否决：共享设置卡不能跨越客户端 bundle 纯度边界值导入官方 UI 原语；对齐其 token 选择（底轨填充、layer-1 滑块、投影）即可保持视觉语言一致，同时既有 `SegmentGroup` 的滑块测量仍是家族自己的实现。

**让模型下拉占满宽度并去掉 tooltip。** 否决：整宽下拉会压过周围所有控件；248px 已能显示常见路由而不截断，原生 `title` 覆盖剩余情况。

## Consequences

- 所有家族设置卡（梁神、智能体、任务看板、团队、用量、市场、真实浏览器、Web 扩展）共享新的行节奏、覆盖元信息样式、分段底轨与控件宽度；不传新参数的消费者继续渲染共享外壳。
- 在窄容器查询下每个字段按标签、控件堆叠（校验错误占满整行），分段铺满整行；`card.field` / `card.head` / `card.label` 的外部消费者（任务看板团队、看板默认值）无需改标记，因为类名未变。
- 不改设置 schema、键、存储值与 locale 文案；共享副本经 `node scripts/sync-shared.mjs` 重新生成。
- 本记录补充[家族设置卡的身份标记与单行文案](2026-10-01-family-settings-cards-identity-marks-and-copy.md)，其图标、嵌套密度与正文过渡决策保持不变。
- 暗色主题滑块覆盖了 `.segmentGroup` 原先记录的白色透明度高亮，仅 `body[data-ds-dark-theme]` 选择器发生变化。
