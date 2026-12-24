# Agent Note: 使用统计设置页 ModelGo 赞助横幅

Status: implemented

## Problem

已在市场站首页和根 README 投放的 ModelGo 赞助商希望在使用统计设置页顶部获得曝光。直接照搬既有素材会撞上这个界面特有的几个约束：logo SVG 中 Model 字标为白色，放在浅色卡片底上会消失；离线、局域网或远程配对的浏览器打开设置页时未必能访问公网市场站；仅打开设置页不应主动向第三方图床发请求；用量数据异步返回，若把横幅插在已加载数据分支内部，数据到达后会把下方内容顶下去。此外，流量归因必须与市场站首页和 README 入口区分开，便于赞助商单独衡量这个入口的效果。

## Decision

横幅在 UsagePage 中紧贴页面主体内容之前渲染，并受插件 enabled 开关门控。这个位置落在共享设置卡 body 内、卡片头部标题分隔线正下方，位于提供方与刷新行以及页签栏之上，因此用量、个人套餐、Token 银行三个页签共享同一条横幅，插件停用时不显示，也不会在用量接口返回后晚挂载顶动布局。横幅不新增 data-dsh-part 枚举值，使用带可访问名称的语义 aside 标签，并依托根容器已有的 data-dsh-plugin usage 属性归属。

组成方式对齐市场站首页的 partner 横幅而非 README 大图：一个「赞助商」胶囊标签、按 26px 高度展示的 ModelGo SVG logo、一行推广文案，其中 logo、ModelGo.AI 品牌名和本地化的「注册」行动点各自使用独立 a 链接。所有链接都在新标签页打开并带 rel noopener noreferrer sponsored。CSS 类名统一用 partner 前缀，不含 sponsor 或 ad 子串，因为 tsdown 将 CSS Modules 编译为哈希加本地类名，而广告过滤规则会匹配 sponsor 类名，这与市场站当年改名为 mk-partner-banner 的做法一致。横幅在明暗主题下都沿用市场站的深色渐变底色，并显式声明浅色文字与链接颜色；宽度小于 480px 时通过容器查询改为纵向排列。

Logo 从市场站原文件逐字节复制到 packages/dsh-usage/assets/modelgo-logo.svg，并以 base64 SVG data URL 形式内联在 src/client/partner-logo.generated.ts 中，沿用包内鲸元券底图的做法，运行时绝不向 dsh-market.com 请求图片。链接参数复用 utm_source=dsh-web、utm_medium=sponsorship 和 campaign_id=dsh-web，同时把 utm_content 设为 usage-banner、ad_group_id 设为 usage，与首页的 banner 和 README 的 readme 取值区分。文案拆成四个键放进包内 zh 和 en 字典，并在 dsh-i18n 的集中 ru 字典中镜像同名键；键值不含插值占位符，ru 值不使用全角标点，保证 CJK 审计通过。英文促销口径沿用英文根 README 已审定的说法。

## Alternatives considered

内嵌根 README 的赞助大图（两张 2560×640、各约 1.08 MB 的 PNG）被否决，因为它会给设置页包体增加数 MB 体积，只有中英两张位图，且在设置卡片里视觉过重。默认改为直接引用 https://dsh-market.com/assets/sponsors/modelgo-logo.svg 远程图链也被否决：虽然官网换图无需插件发版，但离线或内网用户会看到裂图，每次打开设置页都会向市场站发起请求，且必须额外写失败兜底和防布局抖动逻辑。只挂在 UsageSectionCard 的用量页签分支内被否决，因为需求指向使用统计区顶部而非单一页签，且挂在已加载分支里会等数据返回后才插入横幅。挂在 dsh-web-settings 的 Web 扩展二级页签上方同样被否决：横幅归属 dsh-usage，放到使用统计面板之外要么让无关页签也看到广告，要么迫使 dsh-web-settings 耦合使用统计页签状态。

## Consequences

客户端包体积增加约 14 KB 未压缩 base64（gzip 后约 4 KB），logo 离线即时渲染、零第三方图片请求、点击跳转零 Referer 泄露。赞助商报表可按 utm_content 和 ad_group_id 单独统计来自使用统计设置的点击，而素材或促销文案调整需要随 dsh-usage 发版生效。横幅没有单独的关闭按钮或隐藏开关，与插件总开关同显隐。与包内其他经由本地 t 函数渲染的文案一致，非中文界面在本地函数下渲染包内英文字符串，集中维护的 ru 镜像键用于满足仓库 i18n 门禁。

投放窗口由[服务器控制的投放周期](../bug-fix/2026-12-24-usage-partner-remote-window.zh.md)承接；本记录继续拥有位置、素材与链接组成方式。
