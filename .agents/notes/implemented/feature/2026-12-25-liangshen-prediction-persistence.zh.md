# Agent Note: 梁神预测浏览器本机持久化与轻量建议列表

Status: implemented

## Problem

已生成的下一条指令建议每次浏览器刷新都会消失，即使回合、草稿与设置完全没变，也要重新发起一次模型调用。用户也把原来的面板式菜单（带外框背景、蓝色左竖线、数字编号、常驻 `Alt` 与 `Esc` 键帽条）看成调试面板，而不是对话回复的一部分。恢复缓存建议绝不能复活已收起或已发送的菜单，不能绕过修订号、回合、预设或权限检查，不能在跟随会话模型投影到达前先发空路由请求，也不能把页面刷新和用户主动改配置混为一谈。

## Decision

本记录扩展并与 [梁神预测移入回合尾部并改为显式确认直发](2026-12-25-liangshen-prediction-turn-actions.zh.md) 双向链接，但不改变其回合尾部放置与显式直发决策；更上层的决策背景见 [梁神输入框预测与 Prompt 增强](2026-12-25-liangshen-composer-assistance.md)。生成的候选持久化在浏览器本机 `localStorage` 的单一版本化键 `dsh.liangshen.prediction.v1`（`PREDICTION_STORAGE_VERSION = 1`）下，由 `src/client/prediction-storage.ts` 中的 `PredictionStorageStore` 管理。每个会话只保存最新一条记录，字段仅含 `sessionId`、`turn`、`seq`、`signature`、`effectiveRoute`、`candidates`、`visible`、`dismissed`、`consumed`、`updatedAt`。存储严格限于浏览器本机：不跨设备同步、不与服务器同步，记录绝不包含 API Key、凭据或端点地址（`effectiveRoute` 只是 `provider/model` 路由名）。本地反馈与历史参考决策见 [梁神预测历史会话参考与本地反馈](2026-12-25-liangshen-prediction-history-feedback.zh.md)。

信任与校验边界：`localStorage` 被视为不可信的本源本地输入（同源任意脚本或用户都能改），绝不作为设置或权限的权威来源。信封解析在 `JSON.parse` 前拒绝超过 512KiB 的字符串，要求 `version === 1` 且 `entries` 为普通对象映射，并逐条独立校验每个条目，因此单条损坏不会丢掉其它有效兄弟记录。每条记录必须与映射键一致（`sessionId` 不超过 160 字符且无控制字符），具有非负安全整数 `turn`/`seq`/`updatedAt`、有界且无控制字符的 `signature`（最多 1024 字符）与 `effectiveRoute`（最多 321 字符，由 provider 与模型上限派生），并携带一到三条未经修改即可通过 `normalizeCandidates` 的候选（规范字符串、单条长度与结尾检查、最多三条）。状态布尔值必须恰好组成三种合法组合之一：仅可见（`visible: true, dismissed: false, consumed: false`）、dismissed tombstone（`false, true, false`）或 consumed tombstone（`false, false, true`）。写入通过 `Object.fromEntries` 构造新对象，使 `__proto__` 之类的键不会污染原型。所有 `getItem`、`setItem`、`removeItem` 调用都在 `try/catch` 内执行，存储对象本身的获取也在 `try/catch` 内完成；存储不可用或抛错时降级为实例内内存状态，绝不向 React 或插件生命周期抛错。

上限与淘汰：最多保留 64 个会话，按从旧到新顺序排列；`save` 先删再插把会话移到最新位置，超过 64 时从头部淘汰最旧项，序列化 JSON 超过 512KiB 时也继续淘汰最旧项直到放下。磁盘上已存在超过 64 条有效会话的信封在加载时按 `updatedAt` 只保留最新 64 条。存储为空时调用 `removeItem` 删除 localStorage 键，而不是写一个空对象。

写入、恢复与 tombstone 生命周期：`applyResponse` 在发布可见快照之前先保存精确的规范化 `candidates`、`signature` 与 `effectiveRoute`。在 `evaluateTrack` 中，当满足 `draftReady`（空 plain 草稿、非运行中、权限与子代理模式允许、梁神预设且 `promptPrediction` 开启）、`anchorReady` 且当前签名非空时，控制器读取该会话的已存记录。记录只有在非 tombstone 且匹配当前 `turn`、`seq`、完整 `signature` 与 `effectiveRoute` 时才恢复：恢复时设置 `track.lastRequestedSignature = record.signature` 以禁止发 POST，调用实时 `inputActions.captureInsertion()`，要求其 `draftRev` 等于 `track.latest.draftRev`，并用该当前实时修订号与当前 `track.generation` 发布完全相同的已存候选（绝不使用旧持久化修订号）。草稿非空会在这一步之前隐藏可见结果并提前返回且不改动已存记录，因此之后在同一回合与签名下清空草稿即可零 POST 从存储恢复。`dismiss()` 立即写入 dismissed tombstone；成功的 `adopt` 只在 `submit()` 同步无异常返回之后才写入 consumed tombstone。同步的内存收起、`dismissedSignature` 与 `sending` 锁仍在调用 `submit()` 之前设置（中间没有任何 `await`），因此 `submit()` 内部重入的 `adopt` 仍会被拦截；若 `insertText` 返回 `false`、`insertText` 抛错或 `submit()` 同步抛错，都不会写 consumed tombstone，之前 `visible` 的已存记录保持原样，新建控制器刷新后仍可零 POST 恢复这些候选。

页面刷新、异步水合与改配置的区分：`PredictionClientOptions.isConfigReady`（测试与兼容默认 `() => true`）在 `client/index.ts` 中绑定为 `settingsForm?.getSnapshot().status === 'ready'`。配置未 ready 时，`evaluateTrack` 在更新 `configKey`、清除存储或发请求之前就中止并隐藏返回，因此预水合阶段把 `promptPrediction` 归一化为 `false` 绝不会抹掉已存候选。`SessionTrack` 记录 `configHydrated`（创建时取 `isConfigReady()`）：未 ready 时创建的 track 在第一次 ready 评估时只用已水合配置初始化 `configKey` 而不清存储，并恢复匹配候选。只有水合完成后发生的 `configKey` 变化（`[promptPrediction, predictionCandidates, predictionModel, predictionHistoryReference]`，经 `observe` 或 `refreshConfig` 观测）才会清除该会话持久化记录并重置 `lastRequestedSignature`，保留真实 off/on、`predictionHistoryReference` 开关、模型与候选数修改的重取语义。本地反馈存储使用独立键 `dsh.liangshen.prediction-feedback.v1`，清理候选记录不会删除反馈，反馈变化也不会改动候选 `signature`。已就绪新控制器上配置无变化的初次 `ConfigForm` 订阅或 `refreshConfig()` 同样不清存储。

跟随会话投影引导：跟随模式（`predictionModel === ''`）下，当 `facts.sessionModel` 为 undefined 且已跟踪 `sessionModel` 仍为空时，`observe` 用已存记录的非空 `effectiveRoute` 预填 `track.sessionModel`，使算出的签名与已存签名一致，从而直接恢复候选而不先发空路由 POST 再中止。当真实 `modelSelection` 投影到达且模型相同时，签名不变也不会重新请求；若到达的真实模型不同，`track.sessionModel` 更新、签名变化、恢复的快照被隐藏、过期已存记录被清除，并且恰好发起一次新请求。非空 `predictionModel` 覆盖仍然在 `effectiveRoute` 与签名中优先于 `sessionModel`。

视觉与键盘布局：`PredictionTurnTail` 去掉外框边线、整块菜单背景填充、蓝色左竖线、数字编号与常驻 `kbd`/`Esc` 键帽，同时保留 `data-dsh-plugin="liangshen"` 且只使用既有 `data-dsh-part` 值（`prediction-dock`、`prediction-hint`、`prediction-item`）和 `role="group"`。根容器为 `border: 0` 与 `background: transparent`。轻量标题行把非 emoji SVG 小图标、本地化 `prediction.headerTitle`（`下一步建议` / `Next steps` / `Следующие шаги`）与纯图标关闭按钮配对，关闭按钮 `title` 带 `Esc` 提示、`aria-keyshortcuts` 为 `Escape`。候选是原生 `<button type="button">` 行，`tabIndex` 为 0（关闭按钮同为 0），`min-height: 44px`、圆角、`-webkit-line-clamp` 最多两行并配 `overflow-wrap: anywhere` 与 `word-break: break-word`、尾部非 emoji 发送箭头 SVG，激活/悬停只用柔和的 `--dsw-alias-interactive-bg-hover` 背景而不画 `box-shadow` 竖线；`focus-visible` 在候选与关闭按钮上画出清晰的 2px 主题色轮廓，`@media (max-width: 480px)` 规则让 390px 宽度保持 `min-height: 44px` 与紧凑内边距而不溢出。快捷键说明放在 `title` 提示与 `aria-keyshortcuts`（`Alt+Up/Down`、`Alt+Enter`、`Esc`，文案取本地化 `prediction.hint`）里，不常驻可见。候选获得焦点时调用 `selectIndex` 同步高亮。原生按钮 `Enter` 走浏览器原生的 click 激活进入 `adopt`；窗口 `handleKey` 继续忽略 `button` 目标，绝不吞掉这次 Enter 或重复发送。根容器本地 `onKeyDown` 处理从菜单内部（我们自己的候选或关闭按钮）冒泡上来的非输入法 plain `Escape`，让键盘用户聚焦在菜单里也能收起，同时不削弱窗口对其它 `input`/`button`/`select` 目标以及菜单/模态框的守卫。`adopt` 上既有的全部权限、`draftRev`、owner `turn`/`seq`、签名/代次与 CAS 守卫不变；样式只用既有 design tokens 与 CSS Modules，不引入 UI 框架；所有用户文案中英俄同步且零 emoji。

## Testing

自动化测试覆盖 `PredictionStorageStore` 往返与候选数组隔离拷贝、版本信封键与字段白名单、损坏 JSON、陌生版本、解析前超大字符串、非对象 JSON、十二种非法字段组合（含不规范或未完成结尾候选、非法状态组合、负数或无穷 `updatedAt`、sessionId 与键不匹配）、存储 `get`/`set`/`remove` 抛异常与 `null` 存储均不抛出、无浏览器 localStorage 时实例间隔离、带新近度提升的 64 会话 LRU 淘汰与重载，以及磁盘预先超额裁剪到最新 64 条。控制器测试在一个共享 `StorageLike` 上重建两个 `PredictionClientController` 实例，证明原候选零 POST 恢复且使用新的实时 `draftRev`、非空草稿隐藏但保留并在清空后零 POST 恢复、dismiss 与 consumed tombstone 跨重载不复活且零 POST 零发送、失败 `insertText` 不写 consumed 并在重载后仍可恢复、配置未变的初次 `refreshConfig` 不清存储而候选数变化只重取一次且带新 limit 并更新已存签名、`promptPrediction` 关->开重取、跟随模式初始 `sessionModel: undefined` 用已存 `effectiveRoute` 恢复且零 POST、同模型投影不重取而真实模型变化恰好触发一次 POST 并写入新路由，以及新回合隔离与损坏/超大 localStorage 恢复。组件与 CSS 测试断言无 `kbd`、无数字前缀、标题行图标与「下一步建议」标题及提示、纯图标关闭按钮、候选尾部箭头 SVG、所有候选与关闭按钮 `tabIndex` 为 0、分组/候选/关闭按钮上的 `aria-keyshortcuts`、聚焦同步高亮、未拦截的原生 Enter 点击路径只发一次且再次 Enter 不能重发、聚焦关闭按钮按菜单内 Escape 收起且不发送，以及 CSS 源码中的透明无边框根容器、无 `box-shadow` 或蓝竖线、44px 最小候选高度、focus-visible 轮廓、带 `overflow-wrap: anywhere` 的两行截断、不存在 `.index`/`.kbd`/`.escKbd` 与 `@media (max-width: 480px)` 规则。另有两个控制器测试覆盖生产水合时序（先预置可见已存记录，在 `config=false`/`isConfigReady=false` 且 `sessionModel` undefined 下 `observe` 与 `refreshConfig` 验证零 POST 且不删存储，随后 `ready=true`/`promptPrediction=true` 的 `refreshConfig` 原候选恢复且 `fetch=0`，再在同一控制器真实 off/on 发出一次新 POST）和 submit 异常恢复（`insertText` 后 `submit()` 抛错使 `adopt` 返回 `false`、磁盘记录仍为 `visible: true, consumed: false`，同一 storage 重建后零 POST 恢复候选，且 `submit()` 内重入 `adopt` 仍返回 `false` 且只执行一次 `submit`）。新增测试还验证了 `predictionHistoryReference` 在 `configKey` 与候选签名末尾参与计算（同配置刷新仍零 POST 恢复，未 ready 到首个 ready 的 `historyReference` 变化只初始化基线并零 POST 恢复，水合后真实切换 `false->true` 触发新 POST 且签名变化），以及反馈与配置变化共用存储后端时 v1 候选键与 tombstone 恢复互不破坏。包内 vitest、typecheck、build 与全仓 i18n、文档、emoji、lint、test-standards、runtime-deps 门禁均通过。隔离的真实 DSH Web GUI 使用符合存储契约的预置候选验证：完整页面刷新后原候选精确恢复且预测 POST 为零；手动收起后再次刷新仍隐藏且预测 POST 为零；原生 Enter 只发送一次并持久化 `consumed: true`；发送后的刷新不显示旧候选。桌面 780px 与移动端 390px 截图确认根容器透明无边框、无 `kbd`、触控目标至少 44px、两行换行且无横向溢出，控制台错误与失败请求均为空。探测 Host、浏览器标签页和临时 home 已清理。

## Alternatives considered

把候选持久化放在 Host 或使用 IndexedDB 被否决。候选建议是短暂的单设备输入框界面状态：带上限的同步 `localStorage` 零依赖且足够轻；服务端存储会把本地界面提示混进持久会话数据，IndexedDB 则为了最多几 KB 的数据引入异步生命周期复杂度。

持久化 `draftRev` 并在恢复时沿用旧值被否决。`draftRev` 属于一次存活的编辑器运行时实例；刷新后应以编辑器当前修订号为准。用实时 `captureInsertion()` 重建快照 `draftRev` 并与当前输入事实比对，在不增加请求的前提下保留了 CAS 安全。

恢复记录时不核对完整 `signature`/`effectiveRoute`，或每次 `ConfigForm.subscribe` 触发都清空全部存储被否决。前者会把另一模型或候选数下生成的建议复活；后者会在每次页面加载时抹掉有效记录、破坏刷新恢复。恢复比对完整签名、只在同一 track 存活期内比对 `configKey`，把页面刷新与真实设置修改干净分开。

收起或成功发送后仍恢复菜单，或在 `insertText` 成功前就写 `consumed` 被否决。两者都会造成刷新后重复发送或不受欢迎的弹出；tombstone 与 CAS 成功后的写入顺序让收起和消费在刷新后持久生效，同时不在插入失败时丢候选。

保留数字编号、常驻快捷键条与外框竖线卡片，或在候选按钮上自写 keydown Enter 处理被否决。自写 keydown Enter 与窗口捕获并存有重复提交风险，而原生 `<button>` 的 Enter 转 click 配合窗口 `button` 目标守卫恰好发送一次，焦点与辅助技术行为也保持原生。快捷键可发现性通过 `title` 提示与 `aria-keyshortcuts` 保留。

## Consequences

在最新合格回复与设置都没变时刷新页面，用户会立即看到完全相同的一组建议，不必再花一次模型调用或等待。用户已经收起或处理过的建议不会在同签名下复活，而新回复、换模型、改候选数或显式切换 `promptPrediction` 仍会生成新建议。存储损坏、配额已满或隐私模式禁用存储都不会破坏回合尾部或输入框。

建议列表看起来像安静的行内对话操作，而不是调试卡片，同时快捷键、焦点环、两行可读性、44px 触控目标与全部防误发安全护栏完整保留。持久化只在本浏览器配置内有效，不提供跨设备或服务端同步保证。同工作区历史会话参考与本地候选反馈见双向链接的 [梁神预测历史会话参考与本地反馈](2026-12-25-liangshen-prediction-history-feedback.zh.md)，它们沿用本记录的配置键与恢复约束但不改变 v1 候选记录格式。
