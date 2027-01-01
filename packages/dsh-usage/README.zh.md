# dsh-usage · DeepSeek Harness (DSH) Token 用量明细、API 余额与成本监控插件

[English](README.md) | 中文

<p align="center">
  <img src="https://img.shields.io/npm/v/@linxin666/dsh-usage?style=flat-square" alt="Version">
  &nbsp;
  <img src="https://img.shields.io/badge/DSH-%3E%3D0.4.1--alpha.2-4c6ef5?style=flat-square&amp;labelColor=454a54" alt="DSH">
  &nbsp;
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="License">
</p>

<p align="center">
  <strong>DeepSeek Harness（DSH）官方 Web GUI 与桌面客户端多模型 Token 用量与账单成本监控中心</strong><br>
  <em>每日 Token 消耗明细 · 多供应商 API 余额查询 · 编程套餐进度追踪 · 峰谷时段成本估算 · Token 银行鲸元券</em>
</p>

面向 DeepSeek Harness (DSH) Web GUI 与官方桌面客户端的多模型使用统计与成本监控插件：多 provider 余额与编程套餐用量检测，外加实时 Token 用量台账与成本估算，并在侧栏「设置」行上方提供紧凑的价格速览卡。单会话明细（耗时、首字延迟与逐轮统计）由官方界面负责；本插件聚焦跨提供方余额、套餐窗口、全局账本与峰谷计价、侧栏速览卡、阵型预算熔断与家族更新日志。

## 功能

插件由宿主侧服务与「设置 → Web 扩展 → 使用统计」页面组成（父级缺席时为独立的一级「使用统计」分区），页面位于标题为「使用统计」的共享设置卡内，内部包含「概览」（Overview）与「Token 银行」（Token Bank）两个页签。卡片头部右上角是启用总开关，底部「设置」组提供轮询间隔（秒）（30-3600 秒）、货币（默认 / CNY / USD），以及选 USD 时显示的汇率（1 美元兑多少人民币）：

- **概览页签**：**周期工具条**——分段按钮提供「今日」「近 7 天」「近 30 天」「全部」与「自定义」，周期按本地日历日计算：今日为本地今天单日，近 7 天为今天连同前 6 个自然日共 7 天（today-6 到 today），近 30 天共 30 个自然日（today-29 到 today），全部从台账首个有记录日到今天（单次窗口最多覆盖最近 370 个自然日，超出的起点按最近 370 天截断）。「自定义」打开月历弹层：快捷区间「昨天 / 本月 / 上月」一键生效；支持上/下月翻页（下月翻到当月后禁用，不能选择未来日期）；先点起始日再点结束日自动选定闭区间并立即生效关闭（顺序颠倒自动纠正），按 Escape 或点击弹层外部则关闭弹层且不改变当前周期；在自定义里选择同日区间也可精确到单日。周期选择持久化在浏览器 localStorage（键 `dsh-usage.period`），下次打开恢复合法选择，非法值回退「今日」。工具条右侧显示所选周期的消费估算（按配置货币 CNY/USD 与汇率换算，悬停注明只覆盖 DeepSeek 官方路由、其它渠道未计价）；当周期涉及今天且涉及 DeepSeek 路由时显示峰谷徽标（圆点加「高峰 / 空闲」文字与下一峰谷边界时刻，随钟点自动翻转，不依赖轮询）。DeepSeek 官方路由的高峰时段为北京时间工作日 09:00-12:00 与 14:00-18:00（按双倍计费），周末与中国法定节假日全天为空闲。**刷新控制**——手动刷新按钮立即触发一次宿主上游余额/套餐探测（`POST /api/dsh-usage/refresh`），在真实请求完成前保持忙碌禁用（并发点击合并为同一次在途请求），失败时保留已有页面数据并显示内联错误。自动刷新档位提供「关闭 / 30 秒 / 1 分钟（默认）/ 5 分钟」，保存在 localStorage（键 `dsh-usage.overview.autoRefresh`）；它仅在页面可见且概览区域位于视口内时重读概览缓存与台账窗口数据，不放大上游探测频率——provider 的真实 HTTP 探测仍按配置的轮询间隔（`pollIntervalSec`，默认 60 秒）执行，宿主原有的每分钟一次设置页可见性概览刷新照常更新概览缓存。**额度区**（标题「额度」）——可折叠展开且默认展开，展示当前已配置 provider 的套餐配额窗口与 API 余额（实时当前读数，不随所选历史周期变成历史额度；没有套餐额度或余额数据的 provider 不占卡片位，同一适配器家族只出一个条目，被家族运行时路由遮蔽的休眠目录别名不单独列出）。「卡片 | 表格」视图切换保存在 localStorage（`dsh-usage.quota.layout`，默认 `cards`）；「已用 | 剩余」口径切换（`dsh-usage.quota.mode`，默认 `used`）明确标出当前百分比是已用还是剩余，进度条长度与标签口径一致。卡片视图按自适应网格排列（约 525px 宽的设置弹窗内两列，超窄宽度单列）。每个套餐窗口显示本地化窗口名（5h 显示为 5 小时、week 为每周、month 为每月、monthMembership 为会员每月、monthCode 为 Kimi Code 每月，小时/天类键按数值本地化）、已用或剩余百分比、进度条上的时间已流逝刻度线、「N 天/小时/分钟后重置」倒计时（悬停可见精确重置时间）以及「配速 ±N%」指示（配速 = 已用百分比减去窗口时间已流逝百分比：正数表示快于匀速消耗，悬停说明已用与已流逝百分比，配速正负号在已用与剩余两种口径下保持一致）。纯额度卡省略空白余额行。套餐窗口与 API 余额同卡时，余额行标注来源类型：`deepseek-account` 与 OAuth 登录钱包（如 Kimi Code 加油包余额）标「登录账户」，API key 余额标「API 凭据」，说明登录账户钱包与 API 平台余额是不同口径而非重复项，金额完整单行显示不换行。查询失败错误归属到对应 provider 卡片内以错误色单独显示，不跨卡拼成长段；每张卡底部显示最近一次真实探测读数时间（取 plan/balance/provider 的 `updatedAt`，而非每次请求都刷新的 `overview.updatedAt`）。**KPI 四格横条**——统一外框内的四格卡（窄于约 440px 时排成 2×2）：总 tokens（副行分两行给出未缓存输入与输出；悬停给缓存读/写与未缓存输入明细）、缓存读（副行：缓存命中率 = cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)，无缓存读时不显示命中率；悬停同样给缓存明细）、推理（`reasoningTokens`，副行注明计入输出，不叠加进总 tokens）与次调用（精确调用次数，副行显示该窗口内有调用的活跃提供方数量）。**用量趋势卡**——在近 7 天、近 30 天、全部或跨日自定义等多日周期内，按真实本地日历逐日补零绘制堆叠柱状图（「今日」或自定义同日等单日视图聚焦 KPI 与提供方/模型分解，不绘制单柱趋势图）（无记录日高度为 0，横轴日期连续不被压缩）：下段为输入侧合计（input + cacheRead + cacheWrite），上段为 `outputTokens`，柱高正比于当日总 tokens，右上角标出当日最高值刻度，稀疏的 `MM-DD` 横轴标签与柱子对齐。悬停柱子可见该日 tokens、输入/缓存/输出明细、调用次数与估算消费；点击某天的柱子直接下钻到该日（周期切为该单日区间并进入聚焦单日的视图，提供方、模型与 KPI 同步更新为该日数据），点击「今日」一键回到今天。**分解区**——「提供方」与「模型」两个可折叠列表（默认展开），各自右侧带排序选择「按 Token 量 / 按调用次数 / 按消费估算」（存 localStorage `dsh-usage.breakdown.sort`，默认 `tokens`）。列表放在统一边框容器内并以分隔线分行，每行显示名称（提供方尽量用友好显示名，附「当前」会话 badge）、调用次数与 Token 占比副行、相对总量比例的横条、右侧总量与消费（有估算成本时）以及输入/输出/命中率小字（调用 >= 5 次且缓存命中率 < 50% 时命中率以警示色标出）；模型行副行还显示服务该模型的前两个提供方名称（跨提供方按模型 id 合并统计）。提供方默认展示前 5 个（当前会话 provider 不在前 5 时额外保留显示），超出可通过「查看全部 N 个提供方」展开/收起；模型默认前 8 个，超出可通过「查看全部 N 个模型」展开/收起。**状态与口径说明**——首次加载显示固定尺寸骨架避免布局跳动，首次加载失败显示错误卡与重试按钮；已有数据时后台轮询或手动刷新失败保留整个仪表盘，并在顶部显示内联错误提示与「重试」按钮。所选周期无用量记录时，额度区仍显示当前套餐与余额，多日趋势图与分解区显示对应周期空态提示。概览底部一行口径说明：统计自会话事件流（自插件启用起计），消费估算只含 DeepSeek 官方路由，额度与余额是当前读数。台账从 `session/event` 实时流折叠（`request/header` 归因路由 + `assistant/message` 用量）并持久化到 `$DSH_HOME/dsh-usage/usage-ledger.json`，按本地日保留（`retainDays`），历史日重启后仍在；每日 totals 与消费采用折叠时刻落账值，价目调整不追溯重算历史桶。
- **Token 银行页签**：以台账里全部 provider 的用量铸造「鲸元券」，汇率按 100 万 tokens 兑 1 鲸元（防膨胀）：DeepSeek 官方家族（`deepseek` 目录别名、运行时路由 `deepseek-official`、登录账号使用的 `deepseek-account`）与订阅、中转路由一起计入 token 与调用次数。页签把这些保留台账内的 token 总量折算成票面面额印在钞票图上，附带走票窗口的序列号行，并提供保存图片按钮与（浏览器支持文件分享时的）系统分享按钮。消费行只统计官方家族：优先展示从官方余额观测到的真实累计花费——余额下降即计为消费，充值上涨不计——首次观测到下降前回落为折叠时刻估算，订阅与中转路由没有价目表，永不计入消费。铸造总量优先取宿主的全台账聚合，旧宿主回落为近 30 天；台账没有任何用量时展示空状态。票券上方是一行带标签、统一表单样式的整洁日期工具行，提供「全部保留期 / 今日 / 历史日期」，历史日期从保留期内有记录的日期中单选；选中某个有记录日期即按该日铸造票券，而非整段保留窗口（真实花费观测行是自首次余额观测起的累计值，只在整段窗口下展示，单日票券回落为该日的折叠时刻估算）。票面文字与语言无关（数字、拉丁小字、ISO 日期），导出图在浏览器本地渲染。
- **赞助横幅**：共享设置卡 body 最上方（页签栏之上）展示一条带「赞助商」标识的 ModelGo 横幅，由「概览」与「Token 银行」两个页签共享。市场站下发的投放开关与起止时间经插件包内服务端窗口校验后控制显隐：有效投放期内持续展示，插件停用、不在投放窗口内、远端配置获取失败或校验失败时隐藏。
- **侧栏底部速览卡**：位于侧栏「设置」行上方的紧凑卡片，跟随主视图当前会话的模型路由动态切换——优先读取当前会话模型目录（modelDirectories）中的实时选择（在模型选择器里切换模型或切换会话立即跟随），无当前会话选择或宿主未提供模型目录时回落到最近一次会话事件路由。当前路由属于 DeepSeek 家族时，头条为今日消费（估算，仅统计 DeepSeek 官方路由；今日尚无可计价用量时回落为全部提供方的 tokens 总量），下方是全部提供方的 tokens/调用次数行（调用数同样按 k/M 缩写）与余额（优先取今日消费最高路由，其余以 +N 折叠，悬停可看全部列表），并按当前钟点与日期标出 DeepSeek 峰谷（周末与中国法定节假日全天算空闲，红色只出现在工作日的高峰窗口）：红色圆点加「高峰」、绿色圆点加「空闲」，展开态另有一行注明当前时段何时结束（高峰）或何时进入高峰（空闲）。当前路由不是 DeepSeek（如 Kimi Code）时，卡片显示该路由提供方名称与自身读数，不再出现 DeepSeek 余额与峰谷标记：有套餐额度窗口时显示主额度窗口（优先 5 小时窗口）及已用/剩余百分比（跟随「额度」区已用/剩余口径，展开态附下一额度窗口或余额行），无额度窗口但有 API 余额时显示余额，两者都没有时显示当前提供方今日 tokens 用量。整张卡片主体是一个按钮，点击打开使用统计设置分区，细节只保留在一处；右上角箭头可把卡片收成一行摘要条（当前路由提供方名称 + 峰谷标记（仅 DeepSeek 路由）+ 指标标签 + 指标值），选择跨刷新保持。首个快照到达前或首次加载失败时，同一条摘要会显示卡片名称及本地化的加载/失败文案，而不是只显示「—」；客户端激活时也会主动发起首次概览请求，使仪表盘不依赖侧栏可见性观察器才开始取数。宿主通过官方插件管理器的 `listVersions` 清单为已安装家族挑选与当前运行 DSH 本体版本兼容的最新更新目标（要求 `bundle === true`、无 `incompatible` 标记（已计入 profile 版本豁免）、稳定版安装不自动选预发布版除非当前版本本身带预发布后缀）；优先选 `@linxin666/dsh-web-all`，仅当它非 npm registry 直接依赖时才退回直接依赖 npm registry 的 `@linxin666/dsh-usage`。`/api/dsh-usage/update` 中的 `latest` 即该兼容目标版本（同时由 `targetVersion` 镜像），绝不会用更高的不兼容 npm tag；当 npm `latest` 更高但不兼容时，额外返回 `npmLatest`、`requiresDsh` 与 `hostVersion` 说明差距。`current` 为进程内运行模块在首次读取时缓存的版本，而落地核验读取无缓存的磁盘版本；`/api/dsh-usage/update` 的可选 `job` 字段携带运行中（`running`）任务或待重启生效（`done` 且需重启）的任务摘要（运行版本已与目标一致后不再作为待生效任务返回）。宿主只在后台把该精确兼容目标预下载进 pnpm store（`pnpm store add --store-dir <path> --config.ignore-scripts=true <target>@<latest>`，180 秒超时、64 KB 输出上限、在途去重、就绪后内存缓存、失败冷却 10 分钟可重试、插件停用时中止子进程），不改写 profile 也不触碰运行中插件；link/file/git 安装（`target: null`）或没有兼容新版本（`latest: null`）时不显示提醒。协调器找到兼容更新（`latest` 非空）时缓存计划一小时，未找到（`latest: null`）只缓存两分钟（`USAGE_UPDATE_NEGATIVE_CACHE_MS`），失败不缓存，避免「无更新」结果被长缓存压住新发布。更新提醒层在页面可见时每 5 分钟检查一次 `/api/dsh-usage/update`；请求异常或非 2xx 响应后 1 分钟重试；页面恢复可见、窗口重新聚焦或网络恢复时，若距上次检查已满 2 分钟则立即重查（桌面窗口长期保持可见也能及时感知新版）；兼容目标存在但旧宿主在 HMR 切换期未返回 `target` 字段时按 `@linxin666/dsh-web-all` 兜底显示，显式 `target: null` 仍隐藏。展开与收起状态下提醒均为同一个按钮（非外链），按可更新、正在更新、已就绪点击生效三态之一展示，点击通过 `createPortal` 打开页内弹窗：标题同行展示「更新到 vX」与「自 vY 以来的更新内容」，自动从 `/api/dsh-usage/update/notes` 拉取并聚合严格落在 `(current, latest]` 内各版本的更新说明（wire 返回动态 `categories` 及 `versionCount`/`versionFrom`），按原文 `##` 分节动态归并为带条目数的分类（已知别名归一化，安全、移除与自定义标题保留独立分类不并入其他），`###` 领域小标题映射为子类（无领域小标题的分类直接平铺列表，散项归子类末尾的「其他」），顶部汇总 `{count} 个版本 · v最早 – v最新`，条目后带版本号并保留渲染 markdown 表格（支持列对齐、横向滚动、纯文本节点渲染），左侧目录显示分类与子类，点击平滑跳转到对应锚点并对滚动位置做跟随高亮（点击后锁定高亮直至手动滚轮/触摸，窄屏收起侧栏改为顶部当前分类吸顶条），升级须知默认收起（说明主源为 GitHub Releases，失败或零匹配时回退 npm 精简 packument 版本列表加 jsDelivr 与 raw.githubusercontent.com 说明文件，成功结果缓存 30 分钟），如实标注 `missing`/`truncated`，并在存在更高不兼容 npm 版本时显示原因提示；切换语言直接在已缓存的中英条目间本地切换。弹窗打开期间每 3 秒刷新一次预下载状态，并把预下载状态行固定在底部 footer 的操作按钮上方展示。「立即更新」（仅在 `target` 非空且页面为本机回环地址 `localhost`、`127.0.0.1`、`[::1]` 或官方桌面产品源 `dsh-app://app`（协议 `dsh-app:` 且 hostname 为 `app`）时显示）提交 `/api/dsh-usage/update/apply` 并每 1 秒轮询任务状态（服务端仍返回 `running` 时持续按 1 秒轮询且防重入，不在本地 8 分钟到点报错也不因连续 404 误报失败（自更新 HMR 卸载/重挂路由期间的 404/非 2xx/断连视为暂时不可用，服务端返回终态或关闭弹窗才结束轮询）；任务状态持久化在 `$DSH_HOME/dsh-usage/update-job.json`，后台执行循环仍在运行时绝不只凭磁盘版本或超时提前判完成）；正式更新走官方进程内 `pluginManager.updateBundle(target, targetVersion, { registry, requestId })`（`registry !== undefined` 即传，含 `null` 原样透传），registry 取 `listVersions` 同源结果：安装参数为精确版本（profile 中该依赖声明会被写成精确版本号）；`start` 串行互斥，同一时间只跑一个内联更新任务（同目标 `running` 任务幂等复用，不同目标并发请求返回 409）；`bundle-in-use` 等待后仅重试一次；只在目标仍在 `dependencies` 且已勾选于 `bundles` 时原位恢复原 `dsh.profile.bundles` 下标（带 `.bak-usage-update` 备份、保留原文件权限、剥 BOM 解析，绝不把无依赖条目塞回 `bundles`）；bundle 勾选丢失时经官方 `setBundleEnabled` 恢复；按解析出的当前 profile 目录核实磁盘安装版本，官方结果要求重启或运行中模块版本仍不等于目标版本时标记需重启；若安装与回滚双失败且依赖已不在清单中，错误信息给出可直接执行的官方 `dsh plugin` 恢复命令；顺序/勾选恢复告警写入 `warning` 并在弹窗展示（`updateBundle` 缺席且其 npm latest 等于 `targetVersion` 时才回退网关 `/update`）。非重启 `done` 通过 sessionStorage 按任务 ID 在同一标签页会话内保证最多刷新一次（弹窗层与横幅层共用去重键，弹窗已卸载时横幅层也能补触发一次，刷新后不会重复刷新），需重启 `done` 绝不自动刷新而保留待生效横幅；重开弹窗只恢复运行中任务或仍需重启的待生效任务（运行模块版本已追平目标或普通非重启 `done` 不再恢复，重启到目标版本后不会反复弹出旧重启页）；重启确认前仍先读取 `GET api/plugin-manager/restart` 方案并按方案真实后果请求确认（`systemd` 写明 unit 名），打包桌面无壳重启保证时方案为非 `manual` 的 `desktop`（外部助手自动退出并重开桌面应用，见 [桌面自动重启记录](../../.agents/notes/implemented/bug-fix/2026-12-30-plugin-manager-desktop-auto-restart.md)），提供「重启并生效」确认按钮；`manual` 或方案缺失时只显示手动重启说明（`dsh-app://app` 桌面页面提示完全退出 DeepSeek Harness 后重新打开），绝不发送重启 POST；点击重启后先读 202 应答的 `restart.mode`（降级为 `manual` 时直接转手动说明），进入重启等待后只在服务端响应的 `current` 追平目标版本时才刷新一次，最长等待 3 分钟后回到带错误提示的可操作方案视图。卡片末尾显示更新时间（1 分钟内为「刚刚更新」，1 小时内为 N 分钟前，更早显示具体时刻；悬停显示完整时间），没有峰谷行时同样靠右。仅当卡片位于视口内且页面可见时，以五分钟的宽松周期刷新；侧栏折叠为 56px 栏轨时隐藏，插件停用时消失。
- **宿主预算消费服务（`dshUsage`）**：除 HTTP 概览路由外，宿主通过 `ctx.provide` 发布进程内 Cordis 服务 `dshUsage`（导出名 `DSH_USAGE_SERVICE`）。它提供 `spendSince(sinceMs)`（返回该时刻以来累计的 `{ costCny, tokens, calls }`）和逐样本推送回调 `onSpend(listener)`（消费方无需轮询）。样本保存在有界环中（最多 8,192 条、保留 7 天），在既有的防抖原子写入时持久化到 `$DSH_HOME/dsh-usage/spend-events.json` 并在启动时加载。行被禁用、重启或停止时，`spendSince` 返回 `undefined`（表示未计量，绝不伪造为 0），而经桥接转发的 `onSpend` 订阅在重新启用后依然有效。`dsh-agents` 的阵型运行使用该服务实现预算暂停与询问。
- 探测完全在宿主侧按轮询周期执行（默认 60 秒，可手动刷新）；DeepSeek 官方探测在 DSH 0.2.3-alpha.2+ 上优先调用 `ctx.deepseekAuth.authorize(...)`，其余路由的 API key 经宿主凭据缝解析（`llm-pi-ai` 记录、`apiKeyEnv` 引用），永不进入浏览器。

支持的宿主余额端点：DeepSeek（官方运行时路由 `deepseek-official` 与目录别名 `deepseek` 均可解析）、Moonshot（国内/国际）、OpenRouter、SiliconFlow（国内/国际）、ZenMux。支持的宿主套餐端点：Kimi For Coding、GLM 编程计划（国内 open.bigmodel.cn、国际 api.z.ai——即 pi-ai 目录注册的 `zai` 路由，另兼容 `zai-coding` / `zai-coding-cn` 别名；覆盖 5 小时 / 每周 / 每月窗口与 token 制、积分制套餐）、OpenCode Go、MiniMax、Codex / ChatGPT 订阅（pi-ai OAuth 路由的 access token 取自 pi-ai grant；token 过期时显示错误行，宿主下次跑 Codex 请求自动刷新后恢复）。同时安装了可选的订阅服务插件 `@eddyskywalker/dsh-chatgpt-subscription` 时，客户端还会通过它的同源公开状态与额度路由合并 **20 条**有真实额度或余额语义的线路到对应 provider 卡片（凭据留在宿主侧，只读公开额度 DTO）：ChatGPT / Codex（`codex-chatgpt`）、Claude 订阅（`claude-subscription`）、Kimi Code（`kimi-code`，含加油包钱包余额）、MiniMax Code（`minimax-code`）、Command Code（`command-code`）、GLM Coding Plan（`glm-coding-plan`）、Step Code（`step-code`，含积分桶）、Cline Pass（`cline-pass`）、Qoder（`qoder`）、OpenDesign（`opendesign`，含钱包美元余额）、WorkBuddy（`workbuddy-subscription`）、MOSBRIDGE（`relayone`）、OpenCode Go（`opencode-go` 订阅账号池）、火山方舟 Ark（`volcengine-ark`，需配置账号 AccessKey）、腾讯 TokenHub（`tencent-tokenhub`，企业版需配置 SecretId/SecretKey）、阿里云百炼 Token Plan（`alibaba-token-plan`，需配置 AccessKey 且部署支持控制面查询）、GitHub Copilot（`copilot` 实测权益窗口）、Grok（`grok` 订阅额度百分比）与华为云 CodeArts（`codearts`）、AWS Quick（`aws-quick` 会话池/月度池）。只有 Hub 报告已启用且有账号的线路才会读取并显示；自动轮询只读对方缓存额度（对方未公开控制面缓存的 Ark/TokenHub/百炼额度在客户端按 5 分钟缓存读取），手动刷新按钮才会触发这些线路的强制刷新接口。对方明确没有套餐窗口或官方不公布剩余额度的线路（`antigravity-acp`、`qianwen-token-plan`、`qianfan-token-plan`、`longcat`、`xiaomi-mimo`、`opencode-zen`、`vercel-token-pass`、`sub2api`、`chatgpt-api` 等）不会把缓存命中率或单次 token 数画成套餐额度；直连的 Qwen token 套餐、OpenCode Zen 按量、Anthropic、OpenAI 等没有程序化套餐端点的 provider 也不显示伪余额。

### 消费估算口径

概览工具条、分解行与侧栏速览卡展示的消费估算均按折叠时刻的 DeepSeek 公布峰谷价目表计价（CNY / 百万 tokens；高峰即上表时段，空闲为高峰一半）。当前生效的是 `deepseek-flash`（DeepSeek-V4.1-Flash）与 `deepseek-v4-pro` 两档：已下线的 flash 系列 id（`deepseek-v4-flash`、`deepseek-v4-flash-vision-exp`）按 flash 档计价，`deepseek-v4-pro` 在北京时间 2026-09-14 12:00 被 DeepSeek 路由到 V4.1-Flash 后同样按该档计价。

估算仅覆盖 DeepSeek 官方路由——其他渠道转发的流量（ZenMux、SiliconFlow 等）不计价；未识别的 DeepSeek 模型 id 按 flash 档估算。对 `dshUsage` 预算服务而言，这意味着只有已计价的 DeepSeek 官方路由有非零 `costCny`，而 `tokens` 与 `calls` 覆盖所有上报用量事件的路由；给非 DeepSeek 流量设预算时请使用 token 额度。价目表调整前记录的桶保留旧价，因此调价从发布时点起生效，不追溯历史数据。

官方口径对中国法定节假日全天按空闲计费（即使落在周一至周五），落在周六周日的调休上班日同样按空闲计费。因此周末天然就是空闲时段；本包内置国务院办公厅公布的节假日表（`src/core/holidays.ts`，2020 至 2026 年，取自 MIT 许可的 [chinese-holidays-node](https://github.com/bastengao/chinese-holidays-node) 年度数据、只取 `holiday` 条目），法定节假日的工作日按空闲档估算，避免约两倍的高估。表中没有的年份（晚于 2026）按公布的峰谷时段处理，即工作日按高峰档——估算偏高而非偏低，是更安全的误差方向。

## 安装

要求 DSH 0.4.1-alpha.2 或更高：插件基于 0.4.1-alpha.2 DSH cohort 开发（其设置页即宿主根据插件自身 Config schema 生成的页面），`@deepseek-ai/*` 运行时导入由宿主本体提供。

在 profile（如 `~/.dsh/profiles/web`）中：

```bash
pnpm add @linxin666/dsh-usage
```

并插入 `cordis.patch.yml`（或使用 bundle patch）：

```yaml
- insert:
    - id: usage
      name: '@linxin666/dsh-usage'
```

宿主半区需要重启 `dsh web`；客户端半区刷新页面即生效。概览页签的周期窗口聚合（`/api/dsh-usage/overview` 按 `from` 与 `to` 返回的 `usage.window`）属于宿主半区，重启 `dsh web` 后生效；刷新浏览器即可加载更新后的客户端界面。在旧宿主进程尚未重启时，客户端会自动通过 `/api/dsh-usage/day` 逐日汇总出同样精确的窗口 totals 与提供方/模型分解，无需等待重启即可获得一致数据。完整家族安装的入口在 `设置 -> Web 扩展 -> 使用统计`，默认落在「概览」页签；独立安装时保留 `设置 -> 使用统计`。

## 安全模型

- `/api/dsh-usage/*` 路由（含 `/update`、`/update/notes` 与 `/update/apply`）均自行围栏（宿主层 `auth: anonymous`）：接受 loopback 请求，以及经官方宿主 `connection.admit` 服务准入的连接（包括官方 Remote 登录）。跨站请求与未经准入的非 loopback 请求一律拒绝；已退役的 `dsh-remote-web-ui` 配对服务也不授予访问权限。`POST /api/dsh-usage/update/apply` 额外要求 `isLoopbackRequest`（loopback 套接字、loopback Host、同源 Origin 且无转发头），绝不从请求输入接收包名或版本（只解析固定的两个家族包名常量、`listVersions` 校验过的 semver 以及同源 `registry`），安装、依赖与 lockfile 写入交由官方 `pluginManager.updateBundle` 执行而不是自建安装器；安装返回后仅做受守卫的顺序/勾选恢复（重排前核对目标仍在 `dependencies` 且已勾选于 `bundles`，写前生成 `.bak-usage-update` 备份并保留原文件 mode，勾选恢复走官方 `setBundleEnabled`，不改写其它 profile 字段）；`/api/dsh-usage/update` 非 GET 返回 405；重启请求只由浏览器在读取 plugin-manager 重启方案后发出，`manual` 模式（含 POST 降级返回 `manual`）绝不发重启 POST；`desktop` 模式由插件管理器外部助手退出并重新打开桌面应用，宿主自身不主动退出。后台预下载不使用 shell 启动 `pnpm`，参数仅为 `store add --store-dir <解析出的 store> --config.ignore-scripts=true <固定包名>@<semver>`（pnpm 11 的 `store add` 子命令只接受 `--config.<键>=<值>` 形式的配置旗标）。「立即更新」按钮仅在回环 hostname 或官方桌面产品源 `dsh-app://app` 提供；`dsh-app://app` 请求由桌面主进程 `forwardWebRequest` 剥除 `host`/`origin`/`sec-fetch-site` 并携带桌面私有 cookie 从本机回环转发，因此宿主 `isLoopbackRequest` 照常通过，而直连伪造 `Origin: dsh-app://app` 或 `Host: app` 的请求仍被 403 拒绝。
- 赞助横幅的 logo 内联在客户端包内，设置页不发起第三方图片请求；所有推广链接均在新标签页打开并带 `rel="noopener noreferrer sponsored"`，跳转请求不携带 Referer。仅 host 请求固定的市场站投放 JSON，浏览器只访问同源插件路由；远端配置不能注入推广文案、链接或标记。
- `dshUsage` 预算服务不注册 HTTP 路由，也不暴露任何凭据或密钥：进程内订阅方只能拿到每条样本的 `{ at, costCny, tokens, calls }` 聚合值与按时间戳求和。消费方必须把 `spendSince(...) === undefined` 视为未计量（放行或提示告警）而不是零消费；消费方内部的预算门控也不能约束与本插件无关的其它工具或会话。

## 配置

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 总开关；关闭后不监听、不探测、不注册路由 |
| `pollIntervalSec` | `60` | provider 探测周期（30-3600 秒；改动由宿主重载插件行生效） |
| `retainDays` | `180` | 台账按本地日保留天数（7-730） |
| `spendCurrency` | `CNY` | 消费显示货币（`CNY` 或 `USD`）；设置行另提供「默认」选项（继承配置，缺省为 CNY） |
| `cnyPerUsd` | `7.2` | 1 美元兑人民币金额（0.01-1000），`spendCurrency` 为 `USD` 时用于换算 |

概览页的浏览器本地偏好存放在 localStorage，不写入插件 Config schema：`dsh-usage.period`（所选周期，默认今日）、`dsh-usage.overview.autoRefresh`（概览自动刷新档位，默认 1 分钟）、`dsh-usage.quota.layout`（`cards` 或 `table`）、`dsh-usage.quota.mode`（`used` 或 `remaining`）与 `dsh-usage.breakdown.sort`（`tokens`、`calls` 或 `cost`）。这些键只保存在本机浏览器、按浏览器用户配置生效，清除站点数据即可恢复默认值。

## 已知限制

- 用量统计自插件首次启用起计，不回填历史会话。
- OAuth 类路由（如 qwen OAuth 授权）仅识别类型，不做探测；插件不消耗第三方 OAuth 额度。
- provider 探测失败时保留该 provider 卡片上的最近一次真实读数并内联显示错误；已有概览数据时刷新失败保留仪表盘并显示带「重试」的错误提示。过于频繁的轮询可能触发 provider 限流。
- 台账保留期（`retainDays`）同时约束鲸元券面额与概览可读取的最早台账日期：被清理的天退出保留期合计与票面，「全部」周期从首个保留台账日开始，概览单次窗口最多跨越 370 个自然日。
- Token 银行的「历史日期」只列出保留期内台账有记录的天，超出保留期的日期只显示全零或空态而不会串到别的日期。概览周期区间与自定义月历可以包含无用量记录的天（显示为零高度柱与空分解态），且不能选择今天之后的未来日期。
- 真实花费观测从第一次官方余额观测开始：更早的消费不回补，且只有观测到的余额下降才累计（余额上涨是充值，永不计费）。
- `0.4.34` 版本包含赞助横幅，但没有远端投放读取能力：它既不响应市场站的 `enabled` 开关，也不会按 `endsAt` 自动到期。必须升级到明确包含市场站投放控制能力的版本，这两种机制才能停止横幅。
- `spend-events.json` 最多保留 8,192 条、7 天样本，`spendSince` 只累加保留的样本：超出该窗口或超出环容量的预算区间会少算。该文件随 3 秒防抖与停止时刷盘，且一定在首次持久化加载完成后才写入（加载完成前绝不落盘覆盖）。
