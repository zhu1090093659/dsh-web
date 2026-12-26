# Agent Note: 参考 Magpie 的使用统计概览与周期模型

Status: implemented

## Problem

使用统计设置页此前把日常 token 用量与余额、订阅套餐配额窗口分散在三个页签（用量、个人套餐、Token 银行）。回答「今天跑完这些调用后当前套餐窗口还剩多少」这类日常问题时，用户必须在页签之间来回切换，并在不同统计口径的数字之间心算对照。历史数据查看依赖一个只列有记录日期的独立单日 `select` 下拉和固定的近 30 天水平条形图，任意多日区间无法并排比较；刷新路径又把概览重读与上游 provider 探测混在一起，错误处理与自动刷新定时器还可能引发布局跳动或对第三方配额接口的无预算请求。

Magpie 的 Usage 插件展示了一种更高效的信息架构：当前额度余量、周期 KPI、连续逐日趋势与提供方/模型分解集中在同一个随周期联动的界面上，并支持就地钻取。把这套体验引入 dsh-usage 必须遵守本包特有的约束：台账按本地日历日折叠与持久化而非按小时；Token 银行是用户明确选择保留的既有功能；侧栏速览卡与 ModelGo 赞助横幅各有归属决策与并发工作；provider API key 绝不能到达浏览器；真实的上游探测必须继续受配置的轮询间隔约束。

## Decision

设置分区保留原有挂载位置（存在 `webUiExtensions` 时为「设置 → Web 扩展」下的「使用统计」页签，否则为独立的一级「使用统计」设置分区）、标题为「使用统计」的共享卡片、卡片头部的启用总开关、底部「设置」组（轮询间隔（秒）、货币（默认 / CNY / USD），以及选 USD 时的汇率）以及插件 Config schema。侧栏速览卡点击仍打开该分区，并默认落在「概览」页签。卡片 body 内包含「概览」与「Token 银行」两个页签；ModelGo 赞助横幅位于卡片 body 最上方、页签栏之上，由两个页签共享，并受插件启用开关与经宿主校验的市场投放窗口门控（其位置与素材组成继续由[赞助横幅记录](2026-12-21-usage-partner-banner.md)和[服务端投放窗口记录](../bug-fix/2026-12-24-usage-partner-remote-window.md)拥有）。

「概览」页签在同一所选周期下自上而下叠放周期与刷新工具条、可折叠的额度区、四格 KPI 横条、多日周期的用量趋势卡、「提供方 / 模型」分解列表以及状态与口径说明行（单日视图不渲染单柱趋势卡，避免与下方提供方/模型构成重复）。工具条提供「今日」「近 7 天」「近 30 天」「全部」「自定义」分段按钮，均按本地日历日计算（今天、today-6 到 today、today-29 到 today，以及台账首个有记录日到 today 并截断至最近 370 个自然日）。「自定义」打开月历弹层，带「昨天 / 本月 / 上月」快捷区间，上/下月翻页到当月为止，不可选择未来日期，先点起始日再点结束日即选定闭区间并在完成后立即生效关闭，起止点颠倒时自动纠正顺序，按 Escape 或点击外部关闭弹层且不改变当前周期。同日自定义区间可选定单日；工具条右侧显示所选周期的消费估算（按配置货币格式化，悬停提示仅 DeepSeek 官方路由计价），并在周期涉及今天与 DeepSeek 路由时显示随钟点自动翻转的峰谷徽标及下一峰谷边界时刻。

额度区可折叠且默认展开，始终展示已配置 provider 的实时当前套餐配额窗口与 API 余额，而非所选历史周期的历史额度；既无套餐额度也无余额数据的 provider 不占卡片位，被家族运行时路由遮蔽的休眠目录别名不重复占位（与[仅显示已配置提供方的过滤记录](../simplification/2026-09-09-usage-render-configured-providers-only.md)一致）。它提供「卡片 | 表格」与「已用 | 剩余」切换（进度条长度跟随所选口径标签），把 `5h`、`week`、`month`、`monthMembership`、`monthCode` 等键本地化为窗口名称而非漏出后端英文或原始键，并渲染时间已流逝刻度线、重置倒计时（悬停显示精确重置时间）以及「已用百分比减时间已流逝百分比」的配速（正数表示快于匀速消耗；在已用与剩余两种口径下配速正负号都不翻转）。套餐与 API 余额同卡时，余额来源标为「登录账户」（`deepseek-account`）或「API 凭据」（普通 API key），使登录钱包与 API 平台钱包读起来是两个不同口径；金额单行完整显示，纯额度卡省略空白余额行，查询错误以错误色归属到对应 provider 卡片内，卡片底部时间戳取 plan/balance/provider 的 `updatedAt` 真实探测读数时间。

四格 KPI 横条共用统一外框（窄屏排成 2×2），依次展示总 tokens（副行未缓存输入与输出，悬停给缓存明细）、缓存读（命中率 = `cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)`，缓存读为 0 时隐藏）、推理（`reasoningTokens` 标注计入输出，避免重复相加）与次调用（精确调用数，副行给窗口内有调用的活跃提供方数量）。用量趋势卡在跨日周期内按每个本地日历日补零绘制逐日堆叠柱（下段输入侧 = input + cacheRead + cacheWrite，上段 `outputTokens`，日期连续，稀疏 `MM-DD` 标签对齐柱子），悬停展示 tokens、输入/缓存/输出、调用与估算消费详情。点击柱子即下钻到该单日聚焦视图（趋势卡收起，提供方、模型与 KPI 同步更新为该日数据），点击「今日」回到今天。「提供方」与「模型」列表可折叠，支持按 Token 量、调用次数或消费估算排序，放在统一边框容器内并以分隔线分行，展示调用与占比副行、比例横条、总量与消费及输入/输出/命中率小字（调用 >= 5 且命中率 < 50% 时命中率用警示色）；提供方默认前 5（额外保留不在前 5 的当前会话 provider 并附「当前」badge）加「查看全部」展开收起，模型默认前 8 加「查看全部」；模型行跨提供方按模型 id 合并并列出最多两个服务提供方名称。

刷新路径按成本刻意分离。手动刷新通过单飞封装调用 `POST /api/dsh-usage/refresh`，在真实探测请求结束前让按钮保持忙碌禁用，失败时保留已加载的仪表盘并给出内联错误。自动刷新（关闭 / 30 秒 / 1 分钟默认 / 5 分钟）只在页面可见且概览容器位于视口内时重读概览缓存与台账窗口数据，把真实的 provider HTTP 探测留给配置的 `pollIntervalSec` 宿主轮询（默认 60 秒）以及宿主每分钟一次的可见性门控概览刷新（见[可见性轮询记录](../bug-fix/2026-12-23-dsh-usage-visible-only-polling.md)）。首次加载渲染固定尺寸骨架，首次失败渲染带重试的错误卡，已有数据时刷新失败保留整个仪表盘并给出内联错误与「重试」按钮，周期无记录时额度区照常显示当前配额而多日趋势与分解显示空态。底部口径行写明统计自插件启用起来自会话事件、消费估算只含 DeepSeek 官方路由、额度与余额为当前读数，而每日 totals 与消费保留折叠时刻落账值，不做价目追溯重算。

Token 银行保留鲸元券铸造汇率（100 万 tokens 兑 1 鲸元）、全 provider 计入 token/调用而消费只计官方家族且优先采用实测余额下降、带序列号与日期窗口的票面、本地图片导出、支持时的系统文件分享以及空态与错误处理。其日期选择保留「全部保留期 / 今日 / 保留期内有记录的历史日期」，放进卡片内部一行带标签、统一表单样式的整洁工具行，而非散放在卡片外的裸控件。侧栏速览卡本身保留并发提交 `12ba1320a` 已落地的行为（估算标签与口径悬停提示、活跃 provider 主余额加 +N 折叠、峰谷时钟与相对更新时间），归[侧栏速览卡记录](2026-09-23-usage-sidebar-foot-card.md)拥有。本记录对[最初的使用统计插件记录](2026-08-29-usage-statistics-plugin.md)中的三页签拆分与用量卡单日下拉、以及[单日选择器记录](2026-10-03-usage-per-day-usage-picker.md)中概览侧独立单日 `select` 构成部分取代，而上述旧记录中的台账、计价、探测、`/day` 路由与 Token 银行日期选择决策在所述范围内继续有效。

## Data and persistence

不带查询参数的 `GET /api/dsh-usage/overview` 返回与既有结构完全一致的概览文档，不附带 `usage.window`。同时提供 `from=YYYY-MM-DD` 与 `to=YYYY-MM-DD`、两者均为真实本地日历日期且 `from <= to` 时，在不改动的概览原字段之上附带可选的 `usage.window` 字段：

```ts
export interface UsageWindowView {
  from: string
  to: string
  totals: UsageTokenTotals
  providers: UsageProviderSummary[]
  daily: UsageDayPoint[]
}
```

宿主用 `clampDateKeyRange` 按本地日历边界钳制请求窗口：`to` 不超过今天，跨度不超过 `MAX_WINDOW_DAYS`（370 天），`usage.window.from` 与 `usage.window.to` 如实返回钳制后的起止日期，`daily` 覆盖 `from` 到 `to` 的每一个自然日，台账缺记录的日子补零 totals。只传 `from`/`to` 其中之一、日期格式非法或不是真实日历日、或 `from > to` 时，在调用服务聚合之前返回 HTTP 400 `{ ok: false, error }`。路由声明保持 `auth: 'anonymous'` 并首先执行 `isUsageAllowed` 围栏（loopback 或经 `connection.admit` 准入的连接，跨站拒绝规则保留），`GET /api/dsh-usage/day?date=YYYY-MM-DD` 也保持原有围栏与单日响应，供钻取与旧宿主单日查询使用。

由于宿主侧路由与聚合改动只有在 `dsh web` 重启后才加载，而浏览器刷新会立即加载新客户端 bundle，`loadWindow` 兼容处理尚未输出 `usage.window` 的旧宿主进程响应。在这类旧宿主上，它直接取 `snapshot.usage.today` 作为今日读数，并以并发上限 6 的工作池对窗口内其余日期调用 `GET /api/dsh-usage/day?date=` 读取精确日视图，再用纯函数 `mergeDayViews` 汇总出精确窗口 totals、提供方与模型列表并按真实日历逐日填充 `daily`（空白日自然得到零 totals）。非今日日视图缓存在有界 Map（上限 370+40 条，超出按插入顺序淘汰最旧项）中避免切回历史区间重复请求，手动刷新开始时清空该缓存，调用方取消信号同时传递给 `/day` 请求使过期窗口的未完成请求中止。因此未重启宿主上的今日、7 天、30 天、全部与任意自定义区间的 KPI、提供方与模型分解及逐日柱图都与窗口实际数据精确一致。

所有新增界面偏好只存放在浏览器端 localStorage 中，读取时做合法性校验并对非法值回退默认值，绝不修改宿主 Config schema 或 provider 凭据：

| 键 | 默认值 | 存储值与作用 |
| --- | --- | --- |
| `dsh-usage.period` | `{"kind":"preset","preset":"today"}` | JSON 预设（`today`、`7d`、`30d`、`all`）或 `{"kind":"range","from":"YYYY-MM-DD","to":"YYYY-MM-DD"}`；非法 JSON、未知预设或起止颠倒日期回退为 today |
| `dsh-usage.overview.autoRefresh` | `"60"` | 秒数字符串 `"0"`（关闭）、`"30"`、`"60"` 或 `"300"`；其它值按 60 处理 |
| `dsh-usage.quota.layout` | `"cards"` | `"cards"` 或 `"table"`；其它值按 `cards` 处理 |
| `dsh-usage.quota.mode` | `"used"` | `"used"` 或 `"remaining"`；其它值按 `used` 处理 |
| `dsh-usage.breakdown.sort` | `"tokens"` | `"tokens"`、`"calls"` 或 `"cost"`；其它值按 `tokens` 处理 |

## Testing

`tests/period.spec.ts` 覆盖跨月与闰日的本地日历位移、区间合法性校验与 370 天/今天钳制、预设与自定义周期解析、周期序列化往返与非法存储回退 today、自动刷新/额度布局与口径/分解排序的枚举解析、缓存命中率边界、套餐窗口时长/已流逝百分比/配速计算与重置倒计时档位、非原地修改的分解排序与跨提供方模型合并、任意区间不变量、`loadWindow` 直接读取 `usage.window`、`mergeDayViews` 纯聚合与旧宿主逐日 `/day` 补零精确回退及有界缓存与取消传递路径、不同区间请求隔离，以及单飞 `refreshAsync` 失败保留旧快照与过期响应防护。`tests/routes.spec.ts` 覆盖缺省 `from`/`to` 时概览响应不变、合法参数触发窗口聚合、部分/非法/颠倒参数直接返回 HTTP 400 且不调用服务，以及 `isUsageAllowed` 在窗口参数校验之前先行返回 403（连同既有围栏测试）。界面组件与集成测试（`tests/section-card.spec.tsx`、`tests/section-integration.spec.ts`）覆盖双页签概览与 Token 银行界面、周期工具条与月历交互、额度卡片/表格及已用/剩余切换、KPI 与趋势钻取、分解排序与展开收起上限、Token 银行日期工具行与票券行为、共享赞助横幅位置以及骨架/空态/错误态。既有测试 `tests/foot-card.spec.tsx`、`tests/foot-card-mount.spec.tsx`、`tests/voucher.spec.ts`、`tests/visible-polling.spec.tsx` 与 `tests/locales.spec.ts` 固定保留的速览卡、票券、可见性轮询与 zh/en/ru 多语言行为。

## Alternatives considered

**保留「用量 / 个人套餐 / Token 银行」三页签拆分，只给卡片换皮。** 该方案被否决，因为把套餐配额与余额隔离在独立页签违背了 Magpie 式概览的核心效率——当前额度余量、周期 KPI、逐日趋势与提供方/模型分解本应放在一起联读；想确认今天的调用是否还在 5 小时或每周额度窗口内，用户仍要切页签并对不同口径的数字做心算对照。把用量与套餐合进「概览」让实时额度直接出现在所选周期的 KPI 与趋势上方，同时 Token 银行仍只隔一个页签。

**照搬 Magpie 的「24 小时」预设与最近 N 小时自定义（小时桶）。** 该方案被否决，因为 dsh-usage 台账按本地日历日折叠和持久化样本，磁盘上没有小时桶。要做到忠实的 24 小时窗口就必须修改台账存储粒度与 `usage-ledger.json` 持久化格式，给既有用户台账引入迁移风险，并带来更高的写入频率与磁盘占用。日粒度预设加月历区间直接建立在用户已有的持久化格式上，提供精确且重启后仍成立的数据。

**通过按需全量重扫会话事件日志或另建内存小时折叠来推导小时序列。** 该方案被否决，因为长历史 profile 按需扫描 `session/event` 日志很慢，而且会重复实现台账的路由归因与去重规则（`request/header` / `request/context` 归因加 `assistant/message` 用量）；另起一套临时并行折叠又可能与持久化的日合计不一致。两条路都破坏单一事实源边界，可能给出加总后不等于台账日合计的小时分布。

**在同一任务里同时重写侧栏速览卡。** 该方案被否决，因为并发提交 `12ba1320a` 已经交付并验证了速览卡改进（明确的估算标签、口径悬停提示、活跃 provider 主余额加 +N 折叠、相对更新时间戳）。并行重写只会制造无谓的合并冲突，并有可能覆盖刚刚验证过的修复，而详情下钻本来就已经归设置分区承载。直接合并保留该提交，让速览卡只维护一份已验证实现。

**让自动刷新定时器直接打 `POST /api/dsh-usage/refresh`（或不顾可见性无约束地跑客户端定时器）。** 该方案被否决，因为 30 秒或 1 分钟一次的客户端定时器打 `/refresh` 会绕过用户配置的 `pollIntervalSec`（30-3600 秒），成倍放大对 provider 余额与配额接口的上游请求，诱发限流并架空用户设定的探测节奏。因此自动刷新只在可见且进入视口时重读缓存概览与窗口数据，真实上游探测只由宿主轮询计划或用户手动刷新触发。

**把 Token 银行重做成通用时间序列页签或直接删除。** 该方案被否决，因为鲸元券票面、实测官方花费观测以及本地渲染的图片导出/分享都是已发布、且用户明确选择保留的功能。把它的日期控件收进带标签、统一表单样式的工具行解决的是外观不一致问题，无需抛弃票券模型，也无需把用户赶到一张他们没要求过的通用图表上。

## Consequences

「概览」成为单屏决策界面：额度余量、KPI 合计、逐日补零趋势与可排序分解都跟随同一个周期选择；概览侧的独立单日 `select` 被周期预设加月历区间弹层取代，单日下钻由趋势柱点击或同日自定义区间承担。Token 银行把有记录日期的选择保留在带标签的工具行内。回链 [2026-08-29-usage-statistics-plugin.md](2026-08-29-usage-statistics-plugin.md) 与 [2026-10-03-usage-per-day-usage-picker.md](2026-10-03-usage-per-day-usage-picker.md) 明确标出哪些部分被取代，哪些台账与路由决策继续拥有各自事实。

宿主半区在 `GET /api/dsh-usage/overview` 上新增可选、纯增量的 `usage.window` 字段，并为非法 `from`/`to` 查询提供明确的 400 校验。省略 `from` 与 `to` 的调用方拿到的仍是原有响应结构，旧客户端也会忽略新增字段，两个方向的线上兼容都成立。由于宿主代码运行在 `dsh web` 进程里，用户必须重启 `dsh web` 才能让宿主侧窗口聚合生效，只需刷新浏览器即可加载新客户端；在重启之前，旧宿主客户端回退保证页面可用——单日与精确匹配的预设窗口取精确 providers，只有其它跨段窗口的提供方行暂时采用 `usage.range.providers` 近似值。

五个 localStorage 键（`dsh-usage.period`、`dsh-usage.overview.autoRefresh`、`dsh-usage.quota.layout`、`dsh-usage.quota.mode` 与 `dsh-usage.breakdown.sort`）新增的是浏览器本地偏好状态，按设备上的浏览器 profile 持久化，存储缺失或格式非法时干净地回退默认值。它们绝不写入 `cordis.patch.yml` 或进入 profile 同步。旧 `usage.range` 近 30 天汇总保留在线上响应里，以兼容旧宿主回退与旧客户端，尽管概览的主窗口数据现在来自 `usage.window`。

信任边界保持不变。`/overview`（带或不带 `from`/`to`）、`/day` 与 `/refresh` 都继续先执行 `isUsageAllowed` 再处理参数，provider API key 与 OAuth grant 只在宿主侧解析和使用，不向未授权调用方暴露任何新增凭据、密钥或台账载荷。ModelGo 横幅仍只渲染内联打包 logo 与经宿主校验的固定投放字段，并显示在两个页签上方；`dshUsage` 仍是纯进程内 Cordis 预算服务，不开放 HTTP 入口。
