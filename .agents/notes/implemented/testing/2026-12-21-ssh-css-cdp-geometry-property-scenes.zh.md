# Agent Note: 高价值 CSS 根的 CDP 视口几何属性场景

Status: implemented

## Problem

纯 CSS 与视口布局类 bug 根（SSH 审计中的 b 类，包含 5e31e973c 的 .diff_* 动态键颜色回归、会话行 28px 单行布局、内联元数据宽度上限、hover/触屏动作区可见性、菜单视口收束与内部滚动/命中、主按钮填充 token 安全、窄侧栏溢出）在 jsdom 或 Node forAll 下没有布局几何可验。同时浏览器几何测试不能触碰 127.0.0.1:8099 正在运行的 dsh web，也不能依赖用户显示器。

## Decision

新增自包含确定性脚本 benchmarks/ssh/css-geometry-properties.mjs（并提供 pnpm bench:ssh:css-geometry 别名），覆盖 8 个命名几何场景，每个场景用固定种子 createPrng 生成输入（默认每场景 48 个随机用例，共 384 runs）。脚本用生产一致的 lightningcss [hash]_[local] 规则编译真实 remote-projects.module.css，并把得到的 classMap 注入页面，使动态查找直接用真实的 css['diff_' + kind] 表达式。场景 2 用 TypeScript AST 从 DeviceSelector.tsx 提取真实的 computeSidebarMenuFrame 按 ES2018 转译（去掉 export 以便内联经典 script 运行），让页面直接执行真实 SUT。

每次运行自起独立 headless Chrome（--remote-debugging-port=0 随机端口），放进独立 detached 进程组并使用 os.tmpdir() 下独立临时 user-data-dir，加载临时 file:// HTML 文件（避开本地导航走 HTTP 代理卡住的问题），通过 CDP 读取真实 getBoundingClientRect / getComputedStyle / elementFromPoint / 对比度计算，在 finally 中杀整个 Chrome 进程组并删除临时 profile 和 HTML 文件。

hover 媒体条件：本环境 headless Chrome 的 matchMedia('(hover: hover)') 恒为 false，且 CDP Emulation.setEmulatedMedia 的 features 不覆盖 hover。因此仅在场景 5 和场景 8 中，测试样式表把 @media (hover: hover) 映射为 @media all、@media (hover: none) 映射为 @media not all（或反向映射）来确定性开关其中一个媒体分支，规则体一字不动；并用真实 CDP CSS.forcePseudoState 给固定节点强制 :hover，保留真实伪类特异性和匹配。场景 5 按 flex 子项块化后的真实计算值断言（inline-flex 在 flex 子项上 computed 为 flex，所以可见性看非 none 加宽度大于 0，隐藏态精确断言 none）。

## Testing

最近一次干净本地运行（pnpm bench:ssh:css-geometry）：8 个场景全部 PASS，共 384 runs，页面内计时 535~653ms（RESULT_JSON ok:true），脚本 oxlint exit 0。各场景实测不变量：

- 场景 1 diff 动态键与颜色分离（48 runs）：5 个 diff_* 映射键全在且解析出 5 个不同类；计算色 add rgb(22, 163, 74)、del rgb(239, 68, 68)、hunk rgb(59, 130, 246)、meta rgb(136, 136, 136)、ctx rgb(0, 0, 0) 按断言两两不冲突。
- 场景 2 菜单 frame 视口收束（48 runs）：菜单右缘离视口最小余量 30px；宽度与左缘相对 CSS 变量公式最大偏差 0px。
- 场景 3 会话行 28px 单行（48 runs）：行高区间 [28, 28]，标题最大高度 20px，右缘最大溢出 0px。
- 场景 4 元数据宽度上限（48 runs）：远程 meta 最大占比 0.3734（上限 0.40），本机 meta 最大占比 0.3584（上限 0.38），全部 position 为 static 且单行。
- 场景 5 hover 与触屏可见性（48 runs 覆盖两种模式，CDP 强制 hover）：桌面非 hover 动作区 display 为 none，强制 hover 动作区可见且不与标题矩形重叠、resting 隐藏；触屏动作区可见且宽度 > 0、sessionTime 为 none。
- 场景 6 主按钮填充 token 与对比度（48 runs，设 --dsw-alias-brand-primary 哨兵色 #111111）：填充解析到按钮填充 token 而非 brand-primary，最小对比度 6.22（阈值 >= 4.5）。
- 场景 7 menuPortal 滚动与命中（48 runs）：最大高度 440px 不超上限，长菜单内部滚动后最后一项完整落入可视区且 elementFromPoint 命中该项。
- 场景 8 窄侧栏溢出（48 runs，140~240px 容器且强制 hover 展开动作区）：行宽超出容器最大值 0px。

已用 read_image 审阅过行、diff 与主按钮的汇总截图后删除临时 PNG。取代关系检索确认与 ../bug-fix/2026-12-19-ssh-sidebar-device-menu-ux.zh.md 菜单几何部分相交（已双向交叉链接，未完全取代），PBT 内核纪律见 ./2026-12-21-pbt-kernel-shrink-and-async-guards.zh.md。

## Alternatives considered

不把场景放进默认 vitest，避免无 Chrome 的开发机或 CI 跑 pnpm test 失败；需要时显式执行 pnpm bench:ssh:css-geometry。

纯 CSS 布局几何不必另起一个独立 DSH_HOME 的 dsh web 实例，那样只增加宿主启动开销而布局规则不变。

## Consequences

高价值纯 CSS 几何回归（diff_* 类缺失、28px 行高破坏、meta 超 38%/40%、hover/触屏可见性错乱、菜单越出视口或底部项点不到、brand-primary 误作按钮填充、窄栏行撑破容器）现在有了可执行、亚秒级、自回收的 CDP 几何门禁。运行需本机 /usr/bin/google-chrome 和 devDependencies 中的 lightningcss/typescript。相关：[2026-12-19-ssh-sidebar-device-menu-ux](../bug-fix/2026-12-19-ssh-sidebar-device-menu-ux.zh.md)。
