# Agent Note: HelpHint bubbles replace inline explanation paragraphs

Status: implemented

## Problem

插件家族设置卡共用一个字段渲染器，把每个字段的 `hint` 都画成标签与控件下方占满整行的 `<p>`。仅梁神一张卡就有十五段这样的文字，任务看板里多条字段说明长达三行；用户反馈截图里一屏只放得下八个字段，每个字段的标签和分割线之间夹着两三行灰色说明。自定义设置子面板（`SetupPanel`、`team/settings.tsx`、`AutoSettings.tsx`、`BrowserViewConfig`）与表单密集的界面（智能体小队与 Harness 表单、SSH 主机与密钥弹窗、技能新建与导入页、看板任务弹窗）也各自重复了这一模式。

插件 `Config` schema 本身并不是直接原因：`ctx.configForms` 只是数据与校验服务，没有任何已发布的 `dsh-client-ui-*` 包会把 schemastery `.description()` 元数据画到设置界面上。用户看到的段落全部来自我们自己的客户端卡片和表单，因此修复落在共享外壳与各包视图上。

## Decision

- **`HelpHint` 是共享说明触发组件。** 源文件位于 `shared/client/settings/HelpHint.tsx` 与 `help-hint.module.css`，由 `scripts/sync-shared.mjs` 同步到 `HELP_HINT_CONSUMERS` 的 16 个客户端包，落点为 `src/client/HelpHint.tsx` 和 `src/client/help-hint.module.css`（git-ignored 生成副本）。组件只导入 `react` 与 `react-dom`，因此能穿过客户端 bundle 纯度边界，不需要把官方 UI primitives 打进包。
- **触发器是一颗低调的内联 `?` 按钮。** 它渲染为 16px 圆形按钮，带 `1px` `--dsw-alias-border-l1` 边框、`--dsw-alias-label-tertiary` 颜色、`cursor: help` 与 `corner-shape: round`；悬停、键盘聚焦和展开状态把文字色提到 `--dsw-alias-label-primary` 并铺上 `--dsw-alias-interactive-bg-hover` 底色。按钮带 `data-help-hint=""` 和显式 `aria-label`（共享字段默认 `"? " + label`，可通过 `FieldProps.helpLabel` 或 `HelpHint` 的 `label` prop 覆盖）。
- **悬停与键盘聚焦展开，点击钉住，Esc 关闭；自动聚焦保持关闭。** 指针进入包裹容器或气泡时展开气泡；指针离开时，除非处于钉住态或触发器仍持有非自动焦点，否则关闭。只有当按钮不携带 `data-dsh-automatic-focus` 时聚焦才展开气泡——该属性由官方 `focusWithoutRing` 在弹窗/菜单自动进入与焦点归还时设置，直到失焦或方向键/Tab 导航才移除：因此当标题旁的 `?` 恰好是弹窗第一个可聚焦控件时（如配对面板卡头），弹窗打开不会把气泡弹到内容上，鼠标移开也不会因这份自动焦点而滞留。点击切换 `pinned`，方便触屏和鼠标用户持续阅读。打开期间，文档监听器在外部 `pointerdown` 与 `Tab` 时关闭，在 `Escape` 时以 `preventDefault()` 加捕获阶段 `stopPropagation()` 关闭，保证关闭气泡绝不会连带关闭外层弹窗。打开期间滚动与窗口缩放会更新气泡位置。
- **气泡是挂载到 body 的阅读卡片样式 portal。** `createPortal` 把 `role="tooltip"` 的 `div` 挂到 `document.body`，`z-index: 1500`（高于家族 `1300` 与官方 `1000` 的弹窗层级），使用 `--dsw-alias-bg-base` 背景、`--dsw-alias-border-l2` 边框、10px 圆角、`--dsw-shadow-lv3` 阴影、`padding: 10px 12px`、12px/1.6 字号行高与 `white-space: pre-line`（`

` 分段）。它有 `pointer-events: auto`，指针可以移入气泡并选中文字。首选方向空间不足时在 `bottom` 与 `top` 之间翻转，左边缘对齐触发器左边缘并把 `left` 夹取在 `[8px, innerWidth - width - 8px]` 内，`maxWidth` 默认 300px（并以 `min(maxWidth, 100vw - 16px)` 受视口约束）。
- **触发器隔离自身事件且不放进交互祖先内。** 触发器的 `pointerdown`、`click`、`double-click` 都会 `stopPropagation()`，按 `?` 不会误触外层行或分组的展开折叠。`HelpHint` 始终作为 `<label>` / `<button>` 的兄弟节点放在 flex 容器里（`settings-card.module.css` 的 `.labelGroup` 或各包本地 flex 类），绝不放进 `<label>`、`<button>`、`<summary>` 或可折叠卡片的 `headerAction`（可折叠 `PluginSettingsCard` 的卡片头本身是一个 `<button>`）。
- **共享字段与外壳直接采用气泡。** `ValueField`、`BooleanField`、`ChoiceField` 与 `CardDefaultPresetField` 渲染 `FieldHeadLabel`（label 加 `content = hintTitle ?? hint` 的 `HelpHint`），只在 `invalid` 时输出 `<p className={css.invalid}>`。空 `hint` 字符串既不渲染 `?` 也不渲染 `<p>`（此前 `hint=""` 仍会产生一个空 `<p>` 行）。`PluginSettingsCard` 的 `settings-card.module.css` 中 `.field` 区域为 `"head control"`、`padding: 12px 0`，`.fieldWide` 为 `"head" "control"`，`.invalid` 放在第 2 行（`.fieldWide` 与 440px 容器查询放在第 3 行），正常字段下方不再留空网格轨道或行间距。布尔字段现在在 invalid 时也内联显示 `invalidLabel`。卡片头 `settings.description` 副标题与 `headerAction` 开关保持不变。

## Inline versus bubble boundary

- **收进 `HelpHint` 的内容：** 字段级的静态规则、格式提示、机制解释、设置项 hint 与统计口径脚注放在标签旁 `HelpHint` 里，不再占字段下方的 `<p>`。在第一轮表单基础上，本轮补收：SSH `HostFormDialog` 剩余 4 个字段 hint（`keyPathHint`、`forwardAgentHint`、`environmentHint`、`tagsHint`——改为与 `<label htmlFor>` 平级的 `.labelWithHelp` 兄弟节点，让同弹窗所有字段统一模式）、`NewTaskModal` 的 `aiParseHint`（两句机制长说明收进 `? ` + `new.aiParse`）、`dsh-pet` 私有卡片分叉里的字段 hint（`ValueField`/`BooleanField`/`ChoiceField` 采用 `FieldHeadLabel` 与同款两行 `.field` 网格，宠物字段首次变成单行）、`dsh-skins` 的字段级提示（总开关旁的 `enabledHint`、五个背景滑块说明以及重置按钮旁的 `customThemeResetHint`）。共用同一锚点的成对说明（`subtitle`/`usedHint`、`defaultOff`/`basis`）把现有字符串用 `

` 拼进一个气泡。
- **继续保留在正文的内容：** 卡片头/子卡头/分组的简洁一行短副标题（`PluginSettingsCard` `.description` 与 `settings.petHint` `groupHint`），让折叠态仍能一眼预览内容，而不在每个标题旁缀 `?`；正在操作时的场景提示（`RangeCalendar` 的 `usage.period.hint` 与实时 `daysPicked` 反馈并列、`RemoteConnectionExtension` 的 `extensionSubtitle` 配对入口说明、附件拖放区文案）；描述内容的卡片与条目简介（`dsh-skins` 的 `cardDescription`、`DelegatedSkinCard` 的 `delegatedDescription`、预设 `.cardDesc`、商品简介与皮肤 tagline）；校验与提交错误（`invalid`、`formError`、`keyListError`）；加载/保存/连接/DNT/停用等动态状态（带重试按钮的 `PredictionModelField` 目录覆盖提示、`telemetry.dnt`、`unknownModel`、`offNote`、`integrityNote` 具体不一致文件列表）；解释控件为何禁用或不可用的原因（`lockedHint`、禁用时的 `wrapperSettingsHint`、`hostMissing`、`gateway !== true` 时的 `note.remoteInstall`、`effortNoLevels`、`ExternalWallpaperNotice` 安装/重启状态）；针对当前动作的安全/权限风险提示（`permissionPending`）；危险确认、重启方案与警告。同一句说明已经进了旁边的 `HelpHint` 就不再在正文重复（`team-live` 成员详情空闲态不再重复内联 `teamLive.detail.note`）。
- **Locale 键与已有原生提示保持不变。** 直接复用现有 `locales.ts` 文案作为气泡正文，不新增、不删除、不改写任何键，因此 `zh`/`en`/`ru` 字典（含 `dsh-i18n` 俄语包）字节不变。徽标、按钮和控件上已有的原生 `title` 提示不重复包一层。

## Testing

- 单测在 `shared/tests/help-hint.spec.tsx` 直接覆盖 `HelpHint`（空内容、悬停开关、点击钉住/取消、外部指针与 Escape 关闭、捕获阶段 Escape 隔离不冒泡给父级、键盘聚焦/失焦、自动聚焦（`data-dsh-automatic-focus`）不触发展开也不留住悬停气泡、左对齐与视口夹取、不触发父级 click），并在 `shared/tests/plugin-settings-card.spec.tsx` 中通过共享字段覆盖。各包测试断言说明文字默认不在正文出现、点击后在 portal 到 body 的 tooltip 里出现，同时错误、DNT 提示、禁用原因、能力缺失原因和来源告警保留在正文。
- 第一轮仓库门禁在本地 `dev` 合并并 build 后实跑通过：`pnpm build`、`pnpm typecheck`、`pnpm test`、`pnpm lint`、`pnpm test:standards`、`pnpm test:scripts`、`pnpm i18n:check`、`pnpm emoji:check`、`pnpm runtime-deps:check` 与 `pnpm aggregate:check` 退出码均为 0。
- 第一轮真机 Web GUI 验证在会话自建标签页的 `http://127.0.0.1:8099` 进行（视口 1280x873、默认浅色主题、`pnpm build` 重建客户端 bundle、未重启宿主）：梁神字段行距从 103/79px 收到 57/51px（同裁剪从 8 个字段变 10 个加下一卡片；看板基础卡 8 行变 11 行），真实输入验证了点击钉住、Esc 只关气泡、非法草稿 `abc` 行内报错并在 Esc 后还原 `0` 且未写配置，以及 `NewTaskModal` 内气泡左对齐不探出弹窗且 `elementFromPoint` 命中气泡自身。
- 第二轮平衡版在 `dev` 上、未重启 8099 宿主的条件下验证：`pnpm build`、`pnpm typecheck`、`pnpm -r --no-bail test`（所有工作区包测试套件通过）、`pnpm lint`、`pnpm test:standards`（零新增违规）、`pnpm test:scripts`（641 通过、0 失败）、`pnpm i18n:check`、`pnpm emoji:check`、`pnpm docs:check`、`pnpm runtime-deps:check` 与 `pnpm aggregate:check` 退出码全为 0。各卫星仓内部验证通过：`dsh-pet` `typecheck` + `test`（69 文件、809 测试）+ `build`（提交 `19b595ba8be1676b3298df7b5874eb2be55c72e4` 于 `main`；含 `src/index.ts` 一处纯类型 `z<PetFormInput, PetFormOutput>` 注解，修复 TS2883 声明产物路径命名报错，运行时 schema 零改动）与 `dsh-skins` `typecheck` + `test`（79 文件、876 测试）+ `build`（提交 `3d1cd2bf1e894d8d2700bbeb5723ec477f7abf61` 于原钉扎 detached HEAD；`peerDependencies` 新增 `react-dom` `^18.2.0 || ^19.3.1` 与 peer react 对齐，`lib/client.js` 中 `react-dom` 保持外部 `require('react-dom')`，lockfile 未动因为 `autoInstallPeers: false` 下 v9 importers 不记录 peerDependencies）。`dsh-presets` 把 `note.remoteInstall` 作为网关不可用提示保留正文，`typecheck` 与 `test`（65 测试）通过。8099 真机确认 Web 插件所有卡片/子卡副标题内联且卡头 `?` 数为 0、展开基础子卡有 10 个字段 `?` 且 0 个内联 hint `<p>`、新建任务 AI 解析气泡左对齐偏移 0 且 Esc 只关气泡、SSH 主机表单私钥路径与标签提示在气泡内且无内联 hint span。由于 `dsh-client-modules` 在宿主启动时一次性解析 `clientPath`，8099 的卫星行仍指向启动时解析的 `.pnpm` `0.4.38` 包；因此卫星界面在另一个独立探针实例上完成真机验证（`DSH_HOME=/tmp/dsh-verify-help-hint`，端口 46075，profile 直接链接工作区包与 `satellites/*`）：皮肤页 `cardDescription` 内联、0 个背景 hint `<p>`、6 个字段 `?` 且 `? 输入卡模糊` 气泡为「只模糊输入卡背后的区域。」；宠物页卡头副标题与 `groupHint` 内联、7 个字段 `?` 且 0 个字段 hint `<p>`，`? 大小（px）` 气泡为「宠物的高度。」。探针进程已停止（46075 端口已关闭、无残留进程），临时标签页已关闭，临时 `DSH_HOME` 已删除。
- `shared/tests/help-hint.spec.tsx` 与 `packages/dsh-remote-bridge/tests/client-pair-panel.spec.tsx` 的自动聚焦回归测试均在修复前验证为红、修复后转绿。本地 `dev` 上仓库门禁退出码全为 0：`pnpm build`、`pnpm typecheck`、`pnpm test`、`pnpm lint`、`pnpm test:standards`、`pnpm test:scripts`、`pnpm docs:check`、`pnpm i18n:check`、`pnpm emoji:check`、`pnpm runtime-deps:check` 与 `pnpm aggregate:check`。真机 Web GUI 验证在 `http://127.0.0.1:8099` 的会话自建标签页完成（视口 1280x873、浅色主题、`pnpm build` 重建客户端 bundle、未重启宿主，profile 将 `dsh-remote-bridge` 符号链接到工作区）：弹窗打开时 `?` 虽持有带 `data-dsh-automatic-focus` 的焦点，气泡保持关闭且二维码无遮挡；悬停打开气泡后把指针移到标题上，即使 `?` 仍持有焦点气泡也会关闭；点击钉住后移开指针仍保持打开；Esc 只关气泡、弹窗保持打开；从弹窗初始焦点按真实 `Tab` 键走完一圈（关闭钮、两个下载/社区链接、复制与重新取码按钮，再回到 `?`）时，只有焦点绕回 `?` 后气泡才展开。验证后会话标签页已全部关闭。

## Alternatives considered

**使用官方 `Tooltip` 原语加 `openOnClick` 与 `IconQuestionOutlineRegular`（`@deepseek-ai/dsh-client-ui-primitives/client`）。** 对正文说明不采用：其气泡 CSS 为 `padding: 3px 7px`、`font-size: 13px`，适合短标签但放两三句中文显得局促；设置了 `pointer-events: none`（无法把鼠标移进气泡保持打开或选中文字）；`label` 只收字符串；依赖 jsdom 缺失的 `ResizeObserver`（且读取 `entries[0].borderBoxSize[0]`）。未在包级 `devDependencies` 声明它的包引用 `primitives/client` 时，Vitest 的 `DSH_DYNAMIC_CLIENT_ALIASES` 会解析到宿主符号链接下的 `src/client/index.ts`，而宿主树缺少传递依赖 `clsx`/`shiki`。

**使用官方 `SettingsValueField` 的 `help` 展开区。** 不采用：它是输入框下方的纯点击 `role="region"` 内联盒，展开会把下方行往下推且不支持悬停展开；`HelpHint` 用 portal 悬浮层同时支持悬停和点击且不挤占文档流。

**使用原生 `title` 属性或以触发器水平居中定位。** 原生 `title` 否决原因：Electron 壳不绘制它（`TagManagerModal` 已记录），触屏无法悬停，样式不可控。气泡以 16px 触发器水平居中曾在真机验证中被观察到：放在左侧 label 旁时，300px 宽气泡会向左探出弹窗内容列左边界；改为左边缘对齐触发器左边缘后气泡完整收在面板内。

**推广 `TagManagerModal` 的纯 CSS `.helpTip` 模式。** 该组件内部原样保留，但不推广到全仓：其非 portal 的 `position: absolute` 气泡会被卡片 `disclosure` 的 overflow 与可滚动弹窗裁剪，且 `:focus-within` 无法通过再次点击同一按钮收起。

**给所有卡头/分组头都加 `?`，把所有副标题与场景提示都收进气泡。** 在后续治理中试过并在真机审阅后否决：每个标题后都缀 `?` 会形成一排问号噪声，还让折叠卡片失去可扫读的内容摘要；把日历选日提示或配对入口说明藏进气泡也拖慢了正在进行的操作。最终平衡规则是短副标题与操作中提示内联、字段级解释进 `?`。

**用 `:focus-visible` 门控聚焦展开，或在配对弹窗里给别的控件标 `data-modal-autofocus`。** 不作为共享修法：官方 `focusWithoutRing` 存在的意义正是键盘触发后的程序化 `.focus()` 否则会带上 focus-visible 样式，因此只看 `:focus-visible` 在键盘用户按 Enter 打开弹窗时仍会自动弹出气泡；而给关闭钮标 `data-modal-autofocus` 只改一个弹窗的初始落点，焦点归还、`Menu` 自动聚焦和其余消费方仍然暴露。在 `HelpHint` 内检查 `data-dsh-automatic-focus` 标记能覆盖所有官方 `focusWithoutRing` 落点，且无需导入 UI primitives。

## Consequences

- 全部 10 个共享卡消费包、`dsh-pet` 私有卡片以及已迁移自定义表单中的字段行收敛为单行（宽分段为标签加整宽分段条），消除了 hint `<p>` 行并恢复纵向密度，同时卡片与分组头保留简洁的内联短副标题，说明文字一字未丢。
- 新增或修改字段提示应使用 `HelpHint` 而不是新加内联 hint 段落；短卡片/分组副标题、操作中提示、状态、错误、禁用原因与安全文案保留正文；该规则已写入 `packages/AGENTS.md`。
- 16 个工作区消费包各自携带 `HelpHint.tsx` 与 `help-hint.module.css` 同步副本（git-ignored 副本计数由 `scripts/sync-shared.test.mjs` 固定）。`dsh-pet` 与 `dsh-skins` 在各自仓内提交了 `HelpHint.tsx` / `help-hint.module.css` 副本（卫星仓是独立 git 仓库，不经 `sync-shared.mjs`）及基于原钉扎基线的本地提交；`dsh-presets` 因剩余提示属网关不可用原因而未改动。主仓 `dev` 在本地记录了 `satellites/dsh-pet` 与 `satellites/dsh-skins` 的新 gitlink 且未推送：推送 gitlink 前必须先把这两个卫星提交推送到各自远程；要让通过 npm 分发的用户获得卫星包改动，还需另行明确授权的卫星发版与版本号升级。
- 使用聚合包做本地卫星开发时：`scripts/link-profile.mjs` 会链接 `~/.dsh/profiles/node_modules/@linxin666/*` 并把 `packages/dsh-web-all/node_modules/@linxin666/*` 从 `.pnpm` tarball 改指本地 `satellites/*`。其 `satifies` 原本把精确版本 `X.Y.Z` 也匹配进 `xRange` 分支导致恒返回 false，使 `decideAggregateRelink` 跳过精确钉住的卫星版本（`0.4.38`）；已补上显式精确版本分支并在 `scripts/link-profile.test.mjs` 加回归测试（22 个测试通过），本机四个卫星包现已链接到本地。由于 `dsh-client-modules` 的 `resolveMeta` 在宿主启动时缓存 `clientPath`，改指后的卫星软链对已运行 GUI 要在用户重启 DSH 服务后才会生效（新起实例则立即生效）。
- 本记录补充[家族设置卡的身份标记与单行文案](../feature/2026-10-01-family-settings-cards-identity-marks-and-copy.md)与[家族设置字段样式与分段控件](../feature/2026-12-26-settings-card-field-chrome-and-segment-pills.md)，仅替代它们的内联提示位置与 `hintTitle` 原生 `title` 事实；图标、卡头副标题、覆盖元信息与分段控件决策保持不变。

